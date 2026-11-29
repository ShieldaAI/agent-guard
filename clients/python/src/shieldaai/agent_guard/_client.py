"""HTTP clients for the Agent Guard decision server (``agent-guard-decide``)."""

from __future__ import annotations

import asyncio
import dataclasses
import datetime
import enum
import functools
import inspect
import ipaddress
import json
import logging
import math
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, TypeVar, Union

from ._errors import ApprovalPending, ServiceError, ToolDenied

__all__ = [
    "AdminClient",
    "TaskClient",
    "Grant",
    "CreatedTask",
    "Allow",
    "Deny",
    "NeedsApproval",
    "Decision",
    "ReportResult",
    "PendingAction",
]

log = logging.getLogger("shieldaai.agent_guard")
F = TypeVar("F", bound=Callable[..., Any])
JsonValue = Any

#: Longest single wait the server accepts, in seconds.
_MAX_WAIT_CHUNK = 25.0


@dataclasses.dataclass(frozen=True)
class Grant:
    """Permission to call one tool on the listed resource IDs. ``"*"`` grants every resource."""

    tool: str
    resources: Sequence[str]

    def _json(self) -> Dict[str, Any]:
        return {"tool": self.tool, "resources": list(self.resources)}


@dataclasses.dataclass(frozen=True)
class CreatedTask:
    """A new task. ``token`` is the only copy: give it to the agent side and keep no other."""

    task_id: str
    token: str = dataclasses.field(repr=False)
    #: Clock milliseconds on the server.
    deadline: int


@dataclasses.dataclass(frozen=True)
class Allow:
    """The call may run now with exactly ``args``. Report the outcome before ``lease_expires_at``."""

    tool: str
    action_id: str
    digest: str
    args: Dict[str, JsonValue]
    resource_id: str
    lease_expires_at: int


@dataclasses.dataclass(frozen=True)
class Deny:
    """Nothing may run. ``message`` is written for the model."""

    tool: str
    code: str
    message: str
    retryable: bool
    detail: Optional[str] = None
    action_id: Optional[str] = None

    def error(self) -> ToolDenied:
        return ToolDenied(
            self.tool,
            self.code,
            self.message,
            retryable=self.retryable,
            detail=self.detail,
            action_id=self.action_id,
        )


@dataclasses.dataclass(frozen=True)
class NeedsApproval:
    """A person has to approve the call first. Ask again with ``TaskClient.wait(action_id)``."""

    tool: str
    action_id: str
    digest: str
    message: str

    def error(self) -> ApprovalPending:
        return ApprovalPending(self.tool, self.action_id, self.message)


Decision = Union[Allow, Deny, NeedsApproval]


@dataclasses.dataclass(frozen=True)
class ReportResult:
    """How the guard recorded a reported call."""

    status: str
    charged: Optional[int] = None
    code: Optional[str] = None
    detail: Optional[str] = None
    message: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class PendingAction:
    """One action waiting for a person. ``args`` came from the model: show them as data."""

    action_id: str
    digest: str
    task_id: str
    principal_id: str
    tenant_id: str
    tool: str
    args: JsonValue
    resource_id: str
    external: bool
    queued_at: int
    state: str
    recipient: Optional[str] = None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: it could carry the bearer token to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


# No proxies either: an HTTP_PROXY variable would otherwise receive the bearer token, even for
# a server on 127.0.0.1. Put the server where the client reaches it directly.
_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def _jsonable(value: Any) -> Any:
    """``json.dumps`` default: pydantic models, dataclasses, enums and dates become JSON."""
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        return dump(mode="json")
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return dataclasses.asdict(value)
    if isinstance(value, enum.Enum):
        return value.value
    if isinstance(value, (datetime.date, datetime.datetime, datetime.time)):
        return value.isoformat()
    if isinstance(value, (set, frozenset, tuple)):
        return list(value)
    raise TypeError(f"{type(value).__name__} is not JSON serializable")


class _Transport:
    def __init__(self, url: str, token: str, timeout: float, allow_insecure_http: bool = False) -> None:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("url must be an http:// or https:// URL")
        if parsed.query or parsed.fragment or parsed.username or parsed.password:
            raise ValueError("url must not contain credentials, a query or a fragment")
        if not isinstance(token, str) or not token or len(token) > 290 or not token.isascii():
            raise ValueError("token must be a non-empty ASCII string")
        if not (isinstance(timeout, (int, float)) and 0 < timeout <= 300):
            raise ValueError("timeout must be between 0 and 300 seconds")
        if parsed.scheme == "http" and not _loopback(parsed.hostname) and not allow_insecure_http:
            raise ValueError(
                "plain http:// to a host other than this machine sends the token unencrypted; use https://, "
                "or pass allow_insecure_http=True on a network you trust"
            )
        self._base = url.rstrip("/")
        self._token = token
        self._timeout = float(timeout)

    def post(self, route: str, body: Mapping[str, Any], *, timeout: Optional[float] = None) -> Any:
        try:
            data = json.dumps(body, default=_jsonable, allow_nan=False).encode("utf-8")
        except (TypeError, ValueError) as error:
            raise ServiceError("REQUEST_INVALID", detail="ARGUMENTS_NOT_JSON") from error
        request = urllib.request.Request(
            self._base + route,
            data=data,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {self._token}",
                "User-Agent": "shieldaai-agent-guard-python",
            },
        )
        try:
            with _OPENER.open(request, timeout=timeout or self._timeout) as response:
                status = response.status
                raw = response.read(16 * 1024 * 1024 + 1)
        except urllib.error.HTTPError as error:
            status = error.code
            raw = error.read(64 * 1024)
            error.close()
        except TimeoutError as error:
            raise ServiceError("TIMEOUT", retryable=True) from error
        except urllib.error.URLError as error:
            if isinstance(error.reason, TimeoutError):
                raise ServiceError("TIMEOUT", retryable=True) from error
            raise ServiceError("CONNECTION_FAILED", retryable=True) from error
        except OSError as error:
            raise ServiceError("CONNECTION_FAILED", retryable=True) from error
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as error:
            raise ServiceError("RESPONSE_INVALID", status=status) from error
        if status != 200:
            problem = payload.get("error") if isinstance(payload, dict) else None
            if isinstance(problem, dict) and isinstance(problem.get("code"), str):
                detail = problem.get("detail")
                raise ServiceError(
                    problem["code"],
                    status=status,
                    retryable=problem.get("retryable") is True,
                    detail=detail if isinstance(detail, str) else None,
                )
            raise ServiceError("RESPONSE_INVALID", status=status)
        if not isinstance(payload, dict):
            raise ServiceError("RESPONSE_INVALID", status=status)
        return payload


def _cost(cost: Optional[Callable[[Any], int]], result: Any, allow: Allow) -> Optional[int]:
    """The cost callback's answer, or None (charge the maximum) when it fails or is not an int."""
    if cost is None:
        return None
    try:
        value = cost(result)
    except Exception as error:  # noqa: BLE001
        log.warning("Agent Guard: the cost function for %s raised %s; charged in full", allow.tool, type(error).__name__)
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        log.warning("Agent Guard: the cost function for %s returned %r, not an int; charged in full", allow.tool, value)
        return None
    return value


def _loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _field(payload: Mapping[str, Any], key: str, kind: type) -> Any:
    value = payload.get(key)
    if not isinstance(value, kind) or isinstance(value, bool) and kind is not bool:
        raise ServiceError("RESPONSE_INVALID", detail=key)
    return value


def _decision(payload: Mapping[str, Any]) -> Decision:
    kind = payload.get("decision")
    tool = _field(payload, "tool", str)
    if kind == "allow":
        args = payload.get("args")
        return Allow(
            tool=tool,
            action_id=_field(payload, "actionId", str),
            digest=_field(payload, "digest", str),
            args=args if isinstance(args, dict) else {},
            resource_id=_field(payload, "resourceId", str),
            lease_expires_at=_field(payload, "leaseExpiresAt", int),
        )
    if kind == "deny":
        detail = payload.get("detail")
        action_id = payload.get("actionId")
        return Deny(
            tool=tool,
            code=_field(payload, "code", str),
            message=_field(payload, "message", str),
            retryable=payload.get("retryable") is True,
            detail=detail if isinstance(detail, str) else None,
            action_id=action_id if isinstance(action_id, str) else None,
        )
    if kind == "require_approval":
        return NeedsApproval(
            tool=tool,
            action_id=_field(payload, "actionId", str),
            digest=_field(payload, "digest", str),
            message=_field(payload, "message", str),
        )
    raise ServiceError("RESPONSE_INVALID", detail="decision")


def _report(payload: Mapping[str, Any]) -> ReportResult:
    status = _field(payload, "status", str)
    charged = payload.get("charged")
    return ReportResult(
        status=status,
        charged=charged if isinstance(charged, int) and not isinstance(charged, bool) else None,
        code=payload.get("code") if isinstance(payload.get("code"), str) else None,
        detail=payload.get("detail") if isinstance(payload.get("detail"), str) else None,
        message=payload.get("message") if isinstance(payload.get("message"), str) else None,
    )


class AdminClient:
    """The host side: creates and revokes tasks and handles approvals.

    It holds the admin token. Keep it in your backend; never give it to the agent side or put
    it where a model's tools can read it.
    """

    def __init__(self, url: str, admin_token: str, *, timeout: float = 10.0, allow_insecure_http: bool = False) -> None:
        self._http = _Transport(url, admin_token, timeout, allow_insecure_http)

    def create_task(
        self,
        *,
        principal_id: str,
        tenant_id: str,
        grants: Iterable[Union[Grant, Mapping[str, Any]]],
        max_calls: int,
        ttl_seconds: float,
        max_concurrent: int = 1,
        max_cost: int = 0,
        allowed_recipients: Optional[Iterable[str]] = None,
        task_id: Optional[str] = None,
    ) -> CreatedTask:
        """Creates a task for one principal and tenant, as authenticated by your own code."""
        ttl_ms = math.ceil(ttl_seconds * 1000)
        body: Dict[str, Any] = {
            "principalId": principal_id,
            "tenantId": tenant_id,
            "grants": [grant._json() if isinstance(grant, Grant) else dict(grant) for grant in grants],
            "budget": {
                "maxCalls": max_calls,
                "ttlMs": ttl_ms,
                "maxConcurrent": max_concurrent,
                "maxCost": max_cost,
            },
        }
        if allowed_recipients is not None:
            body["allowedRecipients"] = list(allowed_recipients)
        if task_id is not None:
            body["id"] = task_id
        payload = self._http.post("/v1/admin/create-task", body)
        return CreatedTask(
            task_id=_field(payload, "taskId", str),
            token=_field(payload, "token", str),
            deadline=_field(payload, "deadline", int),
        )

    def revoke_task(self, task_id: str) -> None:
        """Stops the task. Calls already allowed may still be running on the agent side."""
        self._http.post("/v1/admin/revoke-task", {"taskId": task_id})

    def task_status(self, task_id: str) -> Dict[str, Any]:
        """Counters, budget and revocation state, as the guard reports them."""
        return self._http.post("/v1/admin/task-status", {"taskId": task_id})

    def pending(self, *, task_id: Optional[str] = None, tenant_id: Optional[str] = None) -> List[PendingAction]:
        """Actions waiting for a person, oldest first, optionally for one task or tenant.

        Each has ``state`` ``"pending"`` (approve or reject it) or ``"approved"`` (approved, and
        the agent side has not collected it yet).
        """
        body: Dict[str, Any] = {}
        if task_id is not None:
            body["taskId"] = task_id
        if tenant_id is not None:
            body["tenantId"] = tenant_id
        payload = self._http.post("/v1/admin/pending", body)
        items = payload.get("pending")
        if not isinstance(items, list):
            raise ServiceError("RESPONSE_INVALID", detail="pending")
        result = []
        for item in items:
            if not isinstance(item, dict):
                raise ServiceError("RESPONSE_INVALID", detail="pending")
            result.append(
                PendingAction(
                    action_id=_field(item, "actionId", str),
                    digest=_field(item, "digest", str),
                    task_id=_field(item, "taskId", str),
                    principal_id=_field(item, "principalId", str),
                    tenant_id=_field(item, "tenantId", str),
                    tool=_field(item, "tool", str),
                    args=item.get("args"),
                    resource_id=_field(item, "resourceId", str),
                    external=item.get("external") is True,
                    queued_at=_field(item, "queuedAt", int),
                    state=_field(item, "state", str),
                    recipient=item.get("recipient") if isinstance(item.get("recipient"), str) else None,
                )
            )
        return result

    def approve(self, action_id: str, *, approver_id: str) -> int:
        """Approves one waiting action for ``approver_id``, after your own sign-in check.

        Returns when the approval expires (clock milliseconds); the agent side collects it with
        ``TaskClient.wait()`` before then.
        """
        payload = self._http.post("/v1/admin/approve", {"actionId": action_id, "approverId": approver_id})
        return _field(payload, "expiresAt", int)

    def reject(self, action_id: str) -> None:
        """Denies one waiting action. The agent side receives ``APPROVAL_REJECTED``."""
        self._http.post("/v1/admin/reject", {"actionId": action_id})


class TaskClient:
    """The agent side: asks before each tool call and reports after it.

    It holds one task's token, which can do nothing but decide, wait and report for that task.
    """

    def __init__(self, url: str, token: str, *, timeout: float = 10.0, allow_insecure_http: bool = False) -> None:
        self._http = _Transport(url, token, timeout, allow_insecure_http)

    # -- the protocol ------------------------------------------------------------------------

    def decide(
        self, tool: str, args: Optional[Mapping[str, Any]] = None, *, call_id: Optional[str] = None
    ) -> Decision:
        """Asks whether one call may run. Denials are returned, not raised.

        With ``call_id`` the request is safe to repeat: asking again with the same ID returns
        the first answer instead of starting a second call. After a timeout or a dropped
        connection it is asked once more with the same ID.
        """
        body: Dict[str, Any] = {"tool": tool, "args": dict(args or {})}
        if call_id is not None:
            body["callId"] = call_id
        try:
            return _decision(self._http.post("/v1/decide", body))
        except ServiceError as error:
            if call_id is None or error.code not in ("TIMEOUT", "CONNECTION_FAILED"):
                raise
            return _decision(self._http.post("/v1/decide", body))

    def wait(self, action_id: str, timeout: float = 0.0) -> Decision:
        """Asks again about an action that needed approval, waiting up to ``timeout`` seconds.

        Returns ``Allow`` once a person approved it (report its outcome as for ``decide``),
        ``Deny`` if it was rejected or can no longer run, or ``NeedsApproval`` if nobody decided.
        """
        if timeout < 0:
            raise ValueError("timeout must not be negative")
        deadline = time.monotonic() + timeout
        while True:
            chunk = max(0.0, min(_MAX_WAIT_CHUNK, deadline - time.monotonic()))
            payload = self._http.post(
                "/v1/wait",
                {"actionId": action_id, "timeoutMs": int(chunk * 1000)},
                timeout=self._http._timeout + chunk,
            )
            decision = _decision(payload)
            if not isinstance(decision, NeedsApproval) or time.monotonic() >= deadline:
                return decision

    def report(self, action_id: str, outcome: str, actual_cost: Optional[int] = None) -> ReportResult:
        """Says what happened after ``Allow``: ``"succeeded"`` or ``"failed"``."""
        if outcome not in ("succeeded", "failed"):
            raise ValueError('outcome must be "succeeded" or "failed"')
        body: Dict[str, Any] = {"actionId": action_id, "outcome": outcome}
        if actual_cost is not None:
            body["actualCost"] = actual_cost
        try:
            return _report(self._http.post("/v1/report", body))
        except ServiceError as error:
            # A repeated report returns the first result, so one more try is always safe.
            if error.code not in ("TIMEOUT", "CONNECTION_FAILED"):
                raise
            return _report(self._http.post("/v1/report", body))

    def status(self) -> Dict[str, Any]:
        """This task's counters, budget and revocation state."""
        return self._http.post("/v1/task", {})

    # -- running a call ----------------------------------------------------------------------

    def run(
        self,
        tool: str,
        args: Optional[Mapping[str, Any]],
        call: Callable[[Dict[str, Any]], Any],
        *,
        wait_for_approval: Optional[float] = None,
        cost: Optional[Callable[[Any], int]] = None,
    ) -> Any:
        """Decides, runs ``call(args)`` with the arguments the guard checked, and reports.

        Raises ``ToolDenied`` when the guard refuses and ``ApprovalPending`` when the call
        still waits for a person after ``wait_for_approval`` seconds (default: do not wait).
        If ``call`` raises, the failure is reported and the exception propagates.
        """
        decision = self.decide(tool, args, call_id=uuid.uuid4().hex)
        allow = self._settle(decision, wait_for_approval)
        try:
            result = call(dict(allow.args))
        except BaseException:
            self._report_quietly(allow, "failed")
            raise
        self._report_quietly(allow, "succeeded", _cost(cost, result, allow))
        return result

    async def arun(
        self,
        tool: str,
        args: Optional[Mapping[str, Any]],
        call: Callable[[Dict[str, Any]], Any],
        *,
        wait_for_approval: Optional[float] = None,
        cost: Optional[Callable[[Any], int]] = None,
    ) -> Any:
        """Like ``run`` for a coroutine ``call``; the HTTP requests run in a worker thread."""
        decision = await asyncio.to_thread(self.decide, tool, args, call_id=uuid.uuid4().hex)
        allow = await asyncio.to_thread(self._settle, decision, wait_for_approval)
        try:
            result = await call(dict(allow.args))
        except BaseException:
            await asyncio.to_thread(self._report_quietly, allow, "failed")
            raise
        await asyncio.to_thread(self._report_quietly, allow, "succeeded", _cost(cost, result, allow))
        return result

    def tool(
        self,
        name: Union[str, Callable[..., Any], None] = None,
        *,
        wait_for_approval: Optional[float] = None,
        cost: Optional[Callable[[Any], int]] = None,
    ) -> Any:
        """Decorator: every call of the function goes through the guard first.

        The guard sees the arguments by parameter name, as a JSON object, defaults included, and
        the function runs with the arguments it checked (after a JSON round trip: a tuple arrives
        as a list, a date as a string). Works on plain and ``async`` functions, as ``@guard.tool``
        or ``@guard.tool("name")``. ``name`` defaults to the function's name and must match a tool
        in the server's configuration. For a method, call ``guard.run`` inside it instead.
        """
        if callable(name):
            return self.tool()(name)

        def decorate(function: F) -> F:
            signature = inspect.signature(function)
            for parameter in signature.parameters.values():
                if parameter.kind in (parameter.POSITIONAL_ONLY, parameter.VAR_POSITIONAL):
                    raise TypeError("guarded functions take their arguments by name (no *args or positional-only)")
            first = next(iter(signature.parameters), None)
            if first in ("self", "cls"):
                raise TypeError("guard.tool() decorates plain functions; in a method, call guard.run(...) instead")
            tool_name = name or function.__name__

            def arguments(args: tuple, kwargs: dict) -> Dict[str, Any]:
                bound = signature.bind(*args, **kwargs)
                given = set(bound.arguments)
                # Defaults are sent too, so the guard checks every value the function will see. A
                # default of None is left out: the function gets None either way, and a schema
                # rarely allows null.
                bound.apply_defaults()
                for key in list(bound.arguments):
                    if key not in given and bound.arguments[key] is None:
                        del bound.arguments[key]
                result: Dict[str, Any] = {}
                for key, value in bound.arguments.items():
                    if signature.parameters[key].kind is inspect.Parameter.VAR_KEYWORD:
                        result.update(value)
                    else:
                        result[key] = value
                return result

            if inspect.iscoroutinefunction(function):

                @functools.wraps(function)
                async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                    return await self.arun(
                        tool_name,
                        arguments(args, kwargs),
                        lambda checked: function(**checked),
                        wait_for_approval=wait_for_approval,
                        cost=cost,
                    )

                return async_wrapper  # type: ignore[return-value]

            @functools.wraps(function)
            def wrapper(*args: Any, **kwargs: Any) -> Any:
                return self.run(
                    tool_name,
                    arguments(args, kwargs),
                    lambda checked: function(**checked),
                    wait_for_approval=wait_for_approval,
                    cost=cost,
                )

            return wrapper  # type: ignore[return-value]

        return decorate

    # -- internals ---------------------------------------------------------------------------

    def _settle(self, decision: Decision, wait_for_approval: Optional[float]) -> Allow:
        if isinstance(decision, NeedsApproval) and wait_for_approval:
            decision = self.wait(decision.action_id, wait_for_approval)
        if isinstance(decision, Allow):
            return decision
        raise decision.error()

    def _report_quietly(self, allow: Allow, outcome: str, actual_cost: Optional[int] = None) -> None:
        # The call has run: losing its result because a report failed would be worse. The
        # server records an unreported call as failed when its lease ends.
        try:
            self.report(allow.action_id, outcome, actual_cost)
        except ServiceError as error:
            if error.code == "REQUEST_INVALID" and error.detail == "actualCost" and actual_cost is not None:
                # A cost outside 0..maxCost: report without it, so the full maximum is charged
                # and the slot is freed now rather than when the lease ends.
                log.warning("Agent Guard: cost %r for %s is outside its maximum; charged in full", actual_cost, allow.tool)
                self._report_quietly(allow, outcome)
            else:
                log.warning("Agent Guard: could not report %s for %s (%s)", outcome, allow.tool, error)
        except Exception as error:  # noqa: BLE001
            log.warning("Agent Guard: could not report %s for %s (%s)", outcome, allow.tool, error)
