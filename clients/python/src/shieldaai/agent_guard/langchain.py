"""Guard LangChain and LangGraph tools.

``guard_tools`` wraps existing LangChain tools so every call is decided by the Agent Guard
server before it runs. Use the result anywhere LangChain tools go: ``create_react_agent``,
``ToolNode``, ``model.bind_tools``. Requires ``langchain-core`` (0.3 or later), which this
package does not install.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence, Set

from ._client import TaskClient
from ._errors import GuardError

__all__ = ["guard_tools", "guard_tool", "config_entry"]


def _imports():  # type: ignore[no-untyped-def]
    try:
        from langchain_core.tools import BaseTool, StructuredTool, ToolException  # noqa: F401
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
    sets ``handle_tool_error=True``, so the model reads why instead of the run stopping. Asking
    again for a call that waits for approval does not queue it twice; once a person approved
    it, the next identical call runs it.

    Only the arguments the model sees go to the guard. Injected ones (``InjectedToolArg``,
    ``InjectedState``, ``InjectedToolCallId``) are added back when the tool runs. Tools with
    ``response_format="content_and_artifact"`` keep their artifact.
    ``name`` is the tool's name in the server configuration; default ``tool.name``.
    """
    BaseTool, StructuredTool, ToolException = _imports()
    from langchain_core.messages import ToolMessage

    if not isinstance(tool, BaseTool):
        raise TypeError("guard_tool expects a LangChain BaseTool")
    guarded_name = name or tool.name
    injected_fields = _injected_fields(tool)
    call_id_field = _call_id_field(tool)
    artifact = getattr(tool, "response_format", "content") == "content_and_artifact"
    as_tool_call = artifact or call_id_field is not None

    def split(kwargs: Dict[str, Any]):  # type: ignore[no-untyped-def]
        # Only fields the tool marks as injected stay out of the decision. Everything else goes to
        # the guard, so an argument the schema does not list is refused there, never passed on.
        checked = {key: value for key, value in kwargs.items() if key not in injected_fields}
        injected = {key: value for key, value in kwargs.items() if key in injected_fields}
        return checked, injected

    def tool_input(args: Dict[str, Any], injected: Dict[str, Any]) -> Any:
        merged = {**args, **injected}
        if not as_tool_call:
            return merged
        # A ToolCall, so LangChain fills the call ID in and returns the artifact.
        call_id = merged.pop(call_id_field, None) if call_id_field else None
        return {"type": "tool_call", "id": call_id or "agent-guard", "name": tool.name, "args": merged}

    def output(result: Any) -> Any:
        # A ToolCall invocation returns a ToolMessage, unless the tool returned something LangChain
        # passes through as it is (a LangGraph Command, for one): that goes back unchanged.
        if not as_tool_call or not isinstance(result, ToolMessage):
            return result
        return (result.content, result.artifact) if artifact else result.content

    def call(**kwargs: Any) -> Any:
        checked, injected = split(kwargs)
        try:
            return output(
                guard.run(
                    guarded_name,
                    checked,
                    lambda args: tool.invoke(tool_input(args, injected)),
                    wait_for_approval=wait_for_approval,
                )
            )
        except GuardError as error:
            # Denials and pending approvals go to the model; transport problems are raised too,
            # as a ToolException without detail, so the agent does not retry them blindly.
            raise ToolException(_model_text(error)) from error

    async def acall(**kwargs: Any) -> Any:
        checked, injected = split(kwargs)
        try:
            return output(
                await guard.arun(
                    guarded_name,
                    checked,
                    lambda args: tool.ainvoke(tool_input(args, injected)),
                    wait_for_approval=wait_for_approval,
                )
            )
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
    args_schema = tool.args_schema
    allows_extra = (
        getattr(args_schema, "model_config", {}).get("extra") == "allow"
        if not isinstance(args_schema, dict)
        else args_schema.get("additionalProperties", False) is not False
    )
    if allows_extra or schema.get("additionalProperties", False) is not False:
        raise ValueError(f"{tool.name}: the argument schema accepts extra fields (extra='allow'); the server refuses that")
    schema["additionalProperties"] = False
    return {
        "name": tool.name,
        "description": tool.description,
        "inputSchema": schema,
        "resource": resource,
        **flags,
    }


def _marked(tool: Any, kind: Any) -> Set[str]:
    """Fields of a pydantic ``args_schema`` annotated with ``kind`` or a subclass of it.

    A JSON Schema dict cannot mark a field as injected, so it has none.
    """
    found: Set[str] = set()
    fields = getattr(tool.args_schema, "model_fields", None)
    if not isinstance(fields, dict):
        return found
    for field, info in fields.items():
        for item in getattr(info, "metadata", ()):
            if (isinstance(item, type) and issubclass(item, kind)) or isinstance(item, kind):
                found.add(field)
    return found


def _injected_fields(tool: Any) -> Set[str]:
    """Arguments LangChain or LangGraph fill in (``InjectedToolArg``, ``InjectedState``, ...)."""
    from langchain_core.tools import InjectedToolArg

    return _marked(tool, InjectedToolArg)


def _call_id_field(tool: Any) -> Optional[str]:
    """The argument annotated ``InjectedToolCallId``, if the tool has one."""
    try:
        from langchain_core.tools import InjectedToolCallId
    except ImportError:  # pragma: no cover - older langchain-core
        return None
    return next(iter(sorted(_marked(tool, InjectedToolCallId))), None)


def _model_text(error: GuardError) -> str:
    message = getattr(error, "message", None)
    if isinstance(message, str):
        return message
    return "The permission check could not be completed. Do not retry it now; tell the user."
