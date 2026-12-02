"""Runs the real decision server (``agent-guard-decide`` from this repository) for the tests."""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Iterator

import pytest

REPO = Path(__file__).resolve().parents[3]
CLI = REPO / "packages" / "adapters" / "dist" / "decide-cli.js"

TICKET = {
    "type": "object",
    "properties": {"id": {"type": "string", "pattern": "^[0-9]+$"}},
    "required": ["id"],
    "additionalProperties": False,
}
CONFIG = {
    "version": 1,
    "tools": [
        {"name": "ticket_read", "description": "Read one ticket", "inputSchema": TICKET, "resource": "ticket:{id}"},
        {
            "name": "ticket_close",
            "description": "Close one ticket",
            "inputSchema": TICKET,
            "resource": "ticket:{id}",
            "requiresApproval": True,
        },
        {
            "name": "ticket_bill",
            "description": "Bill time to a ticket",
            "inputSchema": TICKET,
            "resource": "ticket:{id}",
            "maxCost": 10,
        },
    ],
    "service": {"leaseMs": 2000},
}


class Server:
    def __init__(self, url: str, admin_token: str) -> None:
        self.url = url
        self.admin_token = admin_token


@pytest.fixture(scope="session")
def server(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Server]:
    node = shutil.which("node")
    if node is None or not CLI.exists():
        pytest.skip("needs Node.js and a built repository (npm run build) for the decision server")
    config = tmp_path_factory.mktemp("decide") / "decide.json"
    config.write_text(json.dumps(CONFIG))
    token = secrets.token_urlsafe(32)
    # Only what Node needs: PATH, and on Windows SYSTEMROOT.
    env = {key: os.environ[key] for key in ("PATH", "SYSTEMROOT") if key in os.environ}
    process = subprocess.Popen(
        [node, str(CLI), "--config", str(config), "--port", "0"],
        env={**env, "AGENT_GUARD_ADMIN_TOKEN": token},
        stderr=subprocess.PIPE,
        text=True,
    )
    assert process.stderr is not None
    line = process.stderr.readline()
    match = re.search(r"listening on (http://\S+)", line)
    if not match:
        process.kill()
        raise RuntimeError(f"decision server did not start: {line}{process.stderr.read()}")
    # Keep reading the server's stderr, so its warnings can never fill the pipe and stall it.
    threading.Thread(target=process.stderr.read, daemon=True).start()
    try:
        yield Server(match.group(1), token)
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:  # pragma: no cover
            process.kill()


@pytest.fixture()
def admin(server: Server):  # type: ignore[no-untyped-def]
    from shieldaai.agent_guard import AdminClient

    return AdminClient(server.url, server.admin_token)


@pytest.fixture()
def task(server: Server, admin):  # type: ignore[no-untyped-def]
    from shieldaai.agent_guard import Grant, TaskClient

    created = admin.create_task(
        principal_id="user-7",
        tenant_id="acme",
        grants=[
            Grant("ticket_read", ["ticket:42"]),
            Grant("ticket_close", ["ticket:42"]),
            Grant("ticket_bill", ["ticket:42"]),
        ],
        max_calls=20,
        ttl_seconds=120,
        max_cost=100,
    )
    client = TaskClient(server.url, created.token)
    client.task_id = created.task_id  # type: ignore[attr-defined]
    return client

