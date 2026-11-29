"""Guard LangChain and LangGraph tools.

``guard_tools`` wraps existing LangChain tools so every call is decided by the Agent Guard
server before it runs. Use the result anywhere LangChain tools go: ``create_react_agent``,
``ToolNode``, ``model.bind_tools``. Requires ``langchain-core`` (0.3 or later), which this
package does not install.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence

from ._client import TaskClient
from ._errors import GuardError

__all__ = ["guard_tools", "guard_tool", "config_entry"]


def _imports():  # type: ignore[no-untyped-def]
    try:
        from langchain_core.tools import BaseTool, StructuredTool, ToolException
    except ImportError as error:  # pragma: no cover - exercised only without langchain-core
        raise ImportError("shieldaai.agent_guard.langchain needs langchain-core: pip install langchain-core") from error
    return BaseTool, StructuredTool, ToolException


def guard_tool(
    guard: TaskClient,
    tool: Any,
    *,
    name: Optional[str] = None,
    wait_for_approval: Optional[float] = None,
) -> Any:
    """Returns a copy of ``tool`` whose calls go through ``guard`` first.

    The copy has the same name, description and argument schema. A denial or a pending
    approval becomes a ``ToolException`` with the guard's model-facing message, and the copy
    sets ``handle_tool_error=True``, so the model reads why instead of the run stopping.
    ``name`` is the tool's name in the server configuration; default ``tool.name``.
    """
    BaseTool, StructuredTool, ToolException = _imports()
    if not isinstance(tool, BaseTool):
        raise TypeError("guard_tool expects a LangChain BaseTool")
    guarded_name = name or tool.name

    def call(**kwargs: Any) -> Any:
        try:
            return guard.run(guarded_name, kwargs, tool.invoke, wait_for_approval=wait_for_approval)
        except GuardError as error:
            # Denials and pending approvals go to the model; transport problems are raised too,
            # as a ToolException without detail, so the agent does not retry them blindly.
            raise ToolException(_model_text(error)) from error

    async def acall(**kwargs: Any) -> Any:
        try:
            return await guard.arun(guarded_name, kwargs, tool.ainvoke, wait_for_approval=wait_for_approval)
        except GuardError as error:
            raise ToolException(_model_text(error)) from error

    return StructuredTool.from_function(
        func=call,
        coroutine=acall,
        name=tool.name,
        description=tool.description,
        args_schema=tool.args_schema,
        infer_schema=False,
        return_direct=tool.return_direct,
        handle_tool_error=True,
        response_format=getattr(tool, "response_format", "content"),
    )


def guard_tools(
    guard: TaskClient,
    tools: Sequence[Any],
    *,
    wait_for_approval: Optional[float] = None,
) -> List[Any]:
    """``guard_tool`` for each tool, in order."""
    return [guard_tool(guard, tool, wait_for_approval=wait_for_approval) for tool in tools]


def config_entry(tool: Any, *, resource: str, **flags: Any) -> Dict[str, Any]:
    """A tool entry for the server's JSON configuration, built from a LangChain tool.

    ``resource`` is the template for the resource the call touches (for example
    ``"ticket:{id}"``); ``flags`` are the other configuration fields (``requiresApproval``,
    ``readsUntrusted``, ``external`` with ``recipient`` and so on). The input schema is the
    tool's own JSON Schema, so the server checks exactly what the model is shown. Nested models
    (``$ref``) are not supported by the server's schema checker: flatten them first.
    """
    BaseTool, _, _ = _imports()
    if not isinstance(tool, BaseTool):
        raise TypeError("config_entry expects a LangChain BaseTool")
    schema = tool.tool_call_schema.model_json_schema()
    if "$defs" in schema or "$ref" in repr(schema):
        raise ValueError(f"{tool.name}: the argument schema uses $ref; flatten nested models first")
    schema = {key: value for key, value in schema.items() if key not in ("title", "description")}
    schema.setdefault("additionalProperties", False)
    return {
        "name": tool.name,
        "description": tool.description,
        "inputSchema": schema,
        "resource": resource,
        **flags,
    }


def _model_text(error: GuardError) -> str:
    message = getattr(error, "message", None)
    if isinstance(message, str):
        return message
    return "The permission check could not be completed. Do not retry it now; tell the user."
