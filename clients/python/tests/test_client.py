from __future__ import annotations

import asyncio
import http.server
import json
import threading
import time
from typing import Any, Optional

import pytest

from shieldaai.agent_guard import (
    AdminClient,
    Allow,
    ApprovalPending,
    Deny,
    NeedsApproval,
    ServiceError,
    TaskClient,
    ToolDenied,
)


def test_decide_run_and_report(task: TaskClient) -> None:
    decision = task.decide("ticket_read", {"id": "42"})
    assert isinstance(decision, Allow)
    assert decision.args == {"id": "42"}
    assert decision.resource_id == "ticket:42"
    assert task.status()["concurrent"] == 1
    result = task.report(decision.action_id, "succeeded")
    assert result.status == "succeeded" and result.charged == 0
    status = task.status()
    assert status["concurrent"] == 0 and status["calls"] == 1


def test_denials_are_returned_by_decide_and_raised_by_the_decorator(task: TaskClient) -> None:
    denied = task.decide("ticket_read", {"id": "7"})
    assert isinstance(denied, Deny)
    assert denied.code == "GRANT_DENIED"
    assert denied.retryable is False

    ran = []

    @task.tool()
    def ticket_read(id: str) -> str:
        ran.append(id)
        return f"ticket {id}"

    assert ticket_read(id="42") == "ticket 42"
    assert ticket_read("42") == "ticket 42", "positional arguments are sent by name"
    with pytest.raises(ToolDenied) as caught:
        ticket_read(id="7")
    assert caught.value.code == "GRANT_DENIED"
    assert "outside what the current task is allowed" in str(caught.value)
    with pytest.raises(ToolDenied) as invalid:
        ticket_read(id="abc")
    assert invalid.value.code == "ARGUMENT_INVALID" and invalid.value.detail == "SCHEMA_PATTERN"
    assert ran == ["42", "42"]


def test_a_failing_tool_is_reported_and_its_exception_propagates(task: TaskClient) -> None:
    @task.tool("ticket_bill")
    def bill(id: str) -> None:
        raise RuntimeError("billing system down")

    with pytest.raises(RuntimeError, match="billing system down"):
        bill(id="42")
    status = task.status()
    assert status["concurrent"] == 0
    assert status["spent"] == 10, "a failed call is charged its full maximum"


def test_cost_is_reported_from_the_result(task: TaskClient) -> None:
    @task.tool("ticket_bill", cost=lambda minutes: minutes // 10)
    def bill(id: str) -> int:
        return 30

    assert bill(id="42") == 30
    assert task.status()["spent"] == 3


def test_approvals_wait_for_a_person(task: TaskClient, admin: AdminClient) -> None:
    closed = []

    @task.tool("ticket_close")
    def close(id: str) -> str:
        closed.append(id)
        return "closed"

    with pytest.raises(ApprovalPending) as pending:
        close(id="42")
    action_id = pending.value.action_id
    [waiting] = [item for item in admin.pending() if item.action_id == action_id]
    assert waiting.tool == "ticket_close" and waiting.principal_id == "user-7" and waiting.args == {"id": "42"}
    assert isinstance(task.wait(action_id), NeedsApproval)

    timer = threading.Timer(0.3, lambda: admin.approve(action_id, approver_id="lead-3"))
    timer.start()
    decision = task.wait(action_id, timeout=10)
    assert isinstance(decision, Allow)
    task.report(decision.action_id, "succeeded")

    # The decorator can wait itself.
    def approve_next() -> None:
        for _ in range(50):
            items = [item for item in admin.pending() if item.task_id == task.task_id]  # type: ignore[attr-defined]
            if items:
                admin.approve(items[0].action_id, approver_id="lead-3")
                return
            time.sleep(0.05)

    @task.tool("ticket_close", wait_for_approval=10)
    def close_and_wait(id: str) -> str:
        closed.append(id)
        return "closed"

    threading.Thread(target=approve_next).start()
    assert close_and_wait(id="42") == "closed"
    assert closed == ["42"]


def test_a_rejection_reaches_the_agent(task: TaskClient, admin: AdminClient) -> None:
    decision = task.decide("ticket_close", {"id": "42"})
    assert isinstance(decision, NeedsApproval)
    admin.reject(decision.action_id)
    rejected = task.wait(decision.action_id)
    assert isinstance(rejected, Deny) and rejected.code == "APPROVAL_REJECTED"


def test_async_tools(task: TaskClient) -> None:
    @task.tool("ticket_read")
    async def read(id: str) -> str:
        await asyncio.sleep(0)
        return f"ticket {id}"

    assert asyncio.run(read(id="42")) == "ticket 42"
    with pytest.raises(ToolDenied):
        asyncio.run(read(id="7"))


def test_revoked_task(task: TaskClient, admin: AdminClient) -> None:
    admin.revoke_task(task.task_id)  # type: ignore[attr-defined]
    decision = task.decide("ticket_read", {"id": "42"})
    assert isinstance(decision, Deny) and decision.code == "TASK_REVOKED"


def test_protocol_errors_are_service_errors(server: Any, task: TaskClient) -> None:
    with pytest.raises(ServiceError) as wrong:
        TaskClient(server.url, "agd_" + "x" * 43).decide("ticket_read", {"id": "42"})
    assert wrong.value.code == "UNAUTHENTICATED" and wrong.value.status == 401
    with pytest.raises(ServiceError) as missing:
        task.report("no-such-action", "succeeded")
    assert missing.value.code == "ACTION_NOT_FOUND"
    with pytest.raises(ServiceError) as unserializable:
        task.decide("ticket_read", {"id": object()})
    assert unserializable.value.detail == "ARGUMENTS_NOT_JSON"
    with pytest.raises(ServiceError) as closed:
        # Windows retries a refused connection for about 2 s before failing it; a longer timeout
        # lets the refusal arrive first on every platform (elsewhere it is immediate).
        TaskClient("http://127.0.0.1:9", "agd_" + "x" * 43, timeout=15).decide("ticket_read")
    assert closed.value.code == "CONNECTION_FAILED" and closed.value.retryable


def test_constructor_checks() -> None:
    for url in ("ftp://example.com", "http://user:pw@127.0.0.1", "http://127.0.0.1/?q=1", "not a url"):
        with pytest.raises(ValueError):
            TaskClient(url, "token")
    with pytest.raises(ValueError):
        TaskClient("http://127.0.0.1", "")
    with pytest.raises(TypeError):

        @TaskClient("http://127.0.0.1", "t").tool()
        def positional(*args: Any) -> None: ...


class _Handler(http.server.BaseHTTPRequestHandler):
    response: tuple = (200, b"{}", {})

    def do_POST(self) -> None:  # noqa: N802
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        status, body, headers = type(self).response
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: Any) -> None:
        pass


@pytest.fixture()
def fake() -> Any:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.shutdown()


def test_redirects_are_never_followed(fake: Any) -> None:
    _Handler.response = (307, b"", {"Location": "http://example.com/steal"})
    with pytest.raises(ServiceError) as caught:
        TaskClient(f"http://127.0.0.1:{fake.server_port}", "agd_x").decide("t")
    assert caught.value.code == "RESPONSE_INVALID" and caught.value.status == 307


def test_malformed_responses_are_refused(fake: Any) -> None:
    client = TaskClient(f"http://127.0.0.1:{fake.server_port}", "agd_x")
    _Handler.response = (200, b"not json", {})
    with pytest.raises(ServiceError, match="RESPONSE_INVALID"):
        client.decide("t")
    _Handler.response = (200, json.dumps({"decision": "maybe", "tool": "t"}).encode(), {})
    with pytest.raises(ServiceError, match="decision"):
        client.decide("t")
    _Handler.response = (200, json.dumps({"decision": "allow", "tool": "t"}).encode(), {})
    with pytest.raises(ServiceError, match="actionId"):
        client.decide("t")
    _Handler.response = (503, b"<html>", {})
    with pytest.raises(ServiceError) as caught:
        client.decide("t")
    assert caught.value.status == 503


def test_a_lost_report_does_not_lose_the_result(fake: Any, caplog: Any) -> None:
    client = TaskClient(f"http://127.0.0.1:{fake.server_port}", "agd_x")
    allow = {
        "decision": "allow",
        "tool": "t",
        "actionId": "a1",
        "digest": "sha256:0",
        "args": {"x": 1},
        "resourceId": "r",
        "leaseExpiresAt": 1,
    }
    _Handler.response = (200, json.dumps(allow).encode(), {})
    # The fake answers the report with an allow too, which is not a report: the client logs it.
    assert client.run("t", {"x": 1}, lambda args: args["x"] + 1) == 2
    assert "could not report" in caplog.text


# Found by the 1.9.0 reviews.


def test_calling_again_after_approval_runs_the_approved_action(task: TaskClient, admin: AdminClient) -> None:
    @task.tool
    def ticket_close(id: str) -> str:
        return "closed"

    with pytest.raises(ApprovalPending) as first:
        ticket_close(id="42")
    with pytest.raises(ApprovalPending) as second:
        ticket_close(id="42")
    assert second.value.action_id == first.value.action_id, "not queued twice"
    assert len(admin.pending(task_id=task.task_id)) == 1  # type: ignore[attr-defined]
    admin.approve(first.value.action_id, approver_id="lead-3")
    assert ticket_close(id="42") == "closed"
    assert admin.pending(task_id=task.task_id) == []  # type: ignore[attr-defined]


def test_defaults_are_checked_and_methods_are_refused(task: TaskClient) -> None:
    @task.tool("ticket_read")
    def read(id: str = "7") -> str:
        return id

    with pytest.raises(ToolDenied) as caught:
        read()
    assert caught.value.code == "GRANT_DENIED", "the default 7 was sent and checked"
    assert read("42") == "42"
    with pytest.raises(TypeError, match="guard.run"):

        class Desk:
            @task.tool("ticket_read")
            def read(self, id: str) -> str: ...


def test_a_none_default_is_not_sent(task: TaskClient) -> None:
    @task.tool("ticket_read")
    def read(id: str, note: Optional[str] = None) -> str:
        return f"{id}:{note}"

    assert read(id="42") == "42:None", "the schema has no note field, and None is not sent"


def test_a_bad_cost_never_holds_the_slot(task: TaskClient, caplog: Any) -> None:
    @task.tool("ticket_bill", cost=lambda result: 50)
    def over(id: str) -> str:
        return "billed"

    assert over(id="42") == "billed"
    assert task.status()["concurrent"] == 0
    assert task.status()["spent"] == 10, "charged its maximum"

    @task.tool("ticket_bill", cost=lambda result: result["missing"])
    def raising(id: str) -> dict:
        return {}

    assert raising(id="42") == {}
    assert task.status()["concurrent"] == 0
    assert "charged in full" in caplog.text


def test_plain_http_to_another_host_is_refused_and_proxies_are_not_used(monkeypatch: Any) -> None:
    with pytest.raises(ValueError, match="allow_insecure_http"):
        TaskClient("http://guard.internal:8787", "agd_x")
    TaskClient("http://guard.internal:8787", "agd_x", allow_insecure_http=True)
    TaskClient("https://guard.internal", "agd_x")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    from shieldaai.agent_guard import _client

    assert not any(isinstance(h, __import__("urllib.request").request.ProxyHandler) and h.proxies for h in _client._OPENER.handlers)


def test_a_repeated_call_id_returns_the_first_answer(task: TaskClient) -> None:
    first = task.decide("ticket_read", {"id": "42"}, call_id="call-1")
    again = task.decide("ticket_read", {"id": "42"}, call_id="call-1")
    assert isinstance(first, Allow) and isinstance(again, Allow)
    assert again.action_id == first.action_id
    assert task.status()["calls"] == 1, "the repeat started nothing"
    with pytest.raises(ServiceError) as reused:
        task.decide("ticket_read", {"id": "43"}, call_id="call-1")
    assert reused.value.code == "REQUEST_INVALID" and reused.value.detail == "callId"
    task.report(first.action_id, "succeeded")


class _SlowFirst(http.server.BaseHTTPRequestHandler):
    """Answers the first request too late for the client, the second at once; records bodies."""

    bodies: list = []

    def do_POST(self) -> None:  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        type(self).bodies.append(body)
        if len(type(self).bodies) == 1:
            time.sleep(1.5)
        answer = json.dumps(
            {"decision": "deny", "tool": "t", "code": "GRANT_DENIED", "message": "m", "retryable": False}
        ).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        try:
            self.wfile.write(answer)
        except OSError:
            pass

    def log_message(self, *args: Any) -> None:
        pass


def test_a_lost_answer_is_asked_again_with_the_same_call_id() -> None:
    _SlowFirst.bodies = []
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _SlowFirst)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        client = TaskClient(f"http://127.0.0.1:{server.server_port}", "agd_x", timeout=1)
        decision = client.decide("t", {"x": 1}, call_id="c-77")
        assert isinstance(decision, Deny)
        assert [body["callId"] for body in _SlowFirst.bodies] == ["c-77", "c-77"]
        _SlowFirst.bodies = []
        with pytest.raises(ServiceError) as caught:
            client.decide("t", {"x": 1})
        assert caught.value.code == "TIMEOUT", "without a call ID nothing is repeated"
        assert len(_SlowFirst.bodies) == 1
    finally:
        server.shutdown()
