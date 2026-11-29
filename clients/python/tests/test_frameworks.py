from __future__ import annotations

import asyncio
from typing import Annotated

import pytest

# Module level: LangChain resolves these annotations from the module's globals.
try:
    from langchain_core.tools import InjectedToolArg, InjectedToolCallId
except ImportError:  # the tests that use them skip
    InjectedToolArg = InjectedToolCallId = None  # type: ignore[assignment,misc]

from shieldaai.agent_guard import TaskClient


def test_langchain_tools_are_decided_before_they_run(task: TaskClient) -> None:
    pytest.importorskip("langchain_core")
    from langchain_core.tools import tool

    from shieldaai.agent_guard.langchain import config_entry, guard_tools

    ran = []

    @tool
    def ticket_read(id: str) -> str:
        """Read one support ticket."""
        ran.append(id)
        return f"ticket {id}"

    [guarded] = guard_tools(task, [ticket_read])
    assert guarded.name == "ticket_read"
    assert guarded.description == ticket_read.description
    assert guarded.args == ticket_read.args
    assert guarded.invoke({"id": "42"}) == "ticket 42"
    # A denial goes back to the model as text instead of stopping the agent.
    denied = guarded.invoke({"id": "7"})
    assert "outside what the current task is allowed" in denied
    assert asyncio.run(guarded.ainvoke({"id": "42"})) == "ticket 42"
    assert ran == ["42", "42"]
    # Called the way a LangGraph ToolNode calls it: a tool call in, a ToolMessage out.
    message = guarded.invoke({"type": "tool_call", "id": "call-1", "name": "ticket_read", "args": {"id": "7"}})
    assert message.tool_call_id == "call-1" and message.status == "error"

    entry = config_entry(ticket_read, resource="ticket:{id}")
    assert entry["inputSchema"]["required"] == ["id"]
    assert entry["inputSchema"]["additionalProperties"] is False
    assert "title" not in entry["inputSchema"]


def test_langchain_pending_approval_is_a_message(task: TaskClient) -> None:
    pytest.importorskip("langchain_core")
    from langchain_core.tools import tool

    from shieldaai.agent_guard.langchain import guard_tool

    @tool
    def ticket_close(id: str) -> str:
        """Close one support ticket."""
        return "closed"

    guarded = guard_tool(task, ticket_close)
    assert "waiting for approval" in guarded.invoke({"id": "42"})


def test_crewai_tools_are_decided_and_never_cached(task: TaskClient) -> None:
    pytest.importorskip("crewai")
    from crewai.tools import BaseTool
    from pydantic import BaseModel

    from shieldaai.agent_guard.crewai import guard_tools

    class Args(BaseModel):
        id: str

    ran = []

    class ReadTicket(BaseTool):
        name: str = "ticket_read"
        description: str = "Read one support ticket."
        args_schema: type[BaseModel] = Args

        def _run(self, id: str) -> str:
            ran.append(id)
            return f"ticket {id}"

    [guarded] = guard_tools(task, [ReadTicket()])
    assert guarded.name == "ticket_read"
    assert guarded.args_schema is Args
    assert guarded.run(id="42") == "ticket 42"
    assert "outside what the current task is allowed" in guarded.run(id="7")
    assert guarded.cache_function({"id": "42"}, "ticket 42") is False
    assert ran == ["42"]
    assert task.status()["calls"] == 1


def test_langchain_injected_arguments_and_artifacts(task: TaskClient) -> None:
    pytest.importorskip("langchain_core")
    from langchain_core.tools import tool

    from shieldaai.agent_guard.langchain import guard_tool

    @tool
    def ticket_read(id: str, user: Annotated[str, InjectedToolArg], call: Annotated[str, InjectedToolCallId]) -> str:
        """Read one support ticket."""
        return f"{id} for {user} in {call}"

    guarded = guard_tool(task, ticket_read)
    message = guarded.invoke(
        {"type": "tool_call", "id": "call-9", "name": "ticket_read", "args": {"id": "42", "user": "u7"}}
    )
    assert message.content == "42 for u7 in call-9", message.content

    @tool("ticket_read", response_format="content_and_artifact")
    def with_artifact(id: str) -> tuple:
        """Read one support ticket."""
        return f"ticket {id}", {"raw": id}

    message = guard_tool(task, with_artifact).invoke(
        {"type": "tool_call", "id": "call-10", "name": "ticket_read", "args": {"id": "42"}}
    )
    assert message.content == "ticket 42" and message.artifact == {"raw": "42"}
