"""Python client for the Agent Guard decision server.

The server (``agent-guard-decide`` from ``@shieldaai/agent-guard-adapters``) decides whether
each tool call may run; this package asks it before each call, runs the tool with the
arguments it checked, and reports the outcome. No runtime dependencies.

    from shieldaai.agent_guard import TaskClient

    guard = TaskClient("http://127.0.0.1:8787", task_token)

    @guard.tool()
    def ticket_close(id: str) -> str:
        ...

Framework helpers: ``shieldaai.agent_guard.langchain`` (LangChain and LangGraph) and
``shieldaai.agent_guard.crewai``.
"""

from ._client import (
    AdminClient,
    Allow,
    CreatedTask,
    Decision,
    Deny,
    Grant,
    NeedsApproval,
    PendingAction,
    ReportResult,
    TaskClient,
)
from ._errors import ApprovalPending, GuardError, ServiceError, ToolDenied

__version__ = "0.1.0"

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
    "GuardError",
    "ServiceError",
    "ToolDenied",
    "ApprovalPending",
    "__version__",
]
