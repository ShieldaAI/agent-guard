"""Guard CrewAI tools.

``guard_tools`` wraps existing CrewAI tools so every call is decided by the Agent Guard server
before it runs. Pass the result to ``Agent(tools=...)``. Requires ``crewai``, which this package
does not install.
"""

from __future__ import annotations

from typing import Any, List, Optional, Sequence

from ._client import TaskClient
from ._errors import GuardError

__all__ = ["guard_tools", "guard_tool"]


def _base_tool():  # type: ignore[no-untyped-def]
    try:
        from crewai.tools import BaseTool
    except ImportError as error:  # pragma: no cover - exercised only without crewai
        raise ImportError("shieldaai.agent_guard.crewai needs crewai: pip install crewai") from error
    return BaseTool


def _never_cache(_arguments: Any = None, _result: Any = None) -> bool:
    return False


def guard_tool(
    guard: TaskClient,
    tool: Any,
    *,
    name: Optional[str] = None,
    wait_for_approval: Optional[float] = None,
) -> Any:
    """Returns a CrewAI tool with the same name, description and schema whose calls go through ``guard``.

    A denial or a pending approval is returned to the agent as the guard's model-facing
    message. The copy never writes its results to CrewAI's cache, which answers a repeated call
    without running the tool and so without the guard. CrewAI also reads that cache by tool
    name for the whole crew: create the crew (or the agent) with ``cache=False`` so a result
    another agent's tool of the same name cached cannot stand in for a decision.
    ``name`` is the tool's name in the server configuration; default ``tool.name``.
    """
    BaseTool = _base_tool()
    if not isinstance(tool, BaseTool):
        raise TypeError("guard_tool expects a CrewAI BaseTool")
    guarded_name = name or tool.name
    original = tool

    class GuardedTool(BaseTool):  # type: ignore[misc, valid-type]
        def _run(self, **kwargs: Any) -> Any:
            try:
                return guard.run(
                    guarded_name,
                    kwargs,
                    lambda checked: original.run(**checked),
                    wait_for_approval=wait_for_approval,
                )
            except GuardError as error:
                message = getattr(error, "message", None)
                return message if isinstance(message, str) else (
                    "The permission check could not be completed. Do not retry it now; tell the user."
                )

    GuardedTool.__name__ = f"Guarded{type(tool).__name__}"
    return GuardedTool(
        name=tool.name,
        description=tool.description,
        args_schema=tool.args_schema,
        cache_function=_never_cache,
        result_as_answer=getattr(tool, "result_as_answer", False),
    )


def guard_tools(
    guard: TaskClient,
    tools: Sequence[Any],
    *,
    wait_for_approval: Optional[float] = None,
) -> List[Any]:
    """``guard_tool`` for each tool, in order."""
    return [guard_tool(guard, tool, wait_for_approval=wait_for_approval) for tool in tools]
