"""Exceptions raised by the Agent Guard client."""

from __future__ import annotations

from typing import Optional

__all__ = ["GuardError", "ServiceError", "ToolDenied", "ApprovalPending"]


class GuardError(Exception):
    """Base class for every exception this package raises."""


class ServiceError(GuardError):
    """The decision server refused a request, or could not be reached.

    ``code`` is the server's error code (for example ``UNAUTHENTICATED`` or
    ``REQUEST_INVALID``), or ``CONNECTION_FAILED``, ``RESPONSE_INVALID`` or ``TIMEOUT`` when
    the problem is on the way to the server. ``status`` is the HTTP status, when there was one.
    """

    def __init__(
        self,
        code: str,
        *,
        status: Optional[int] = None,
        retryable: bool = False,
        detail: Optional[str] = None,
    ) -> None:
        self.code = code
        self.status = status
        self.retryable = retryable
        self.detail = detail
        text = code if detail is None else f"{code}: {detail}"
        super().__init__(text if status is None else f"{text} (HTTP {status})")


class ToolDenied(GuardError):
    """The guard refused the call; nothing ran.

    ``str(error)`` is ``message``, written for the model: it never contains request data and
    says whether to retry. ``code`` is the guard's code (for example ``GRANT_DENIED``).
    """

    def __init__(
        self,
        tool: str,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        detail: Optional[str] = None,
        action_id: Optional[str] = None,
    ) -> None:
        self.tool = tool
        self.code = code
        self.message = message
        self.retryable = retryable
        self.detail = detail
        self.action_id = action_id
        super().__init__(message)


class ApprovalPending(GuardError):
    """The call needs a person's approval and none has been given yet; nothing ran.

    Ask again later with ``TaskClient.wait(action_id)``. ``str(error)`` is written for the model.
    """

    def __init__(self, tool: str, action_id: str, message: str) -> None:
        self.tool = tool
        self.action_id = action_id
        self.message = message
        super().__init__(message)
