"""Bounded, read-only HTTP requests for official source discovery."""

from __future__ import annotations

import logging
import ssl
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from email.message import Message
from http.client import HTTPException

_RETRY_STATUSES = {408, 429, 500, 502, 503, 504}
_ATTEMPTS = 3
_TIMEOUT = 20
logger = logging.getLogger(__name__)


class SourceRequestError(RuntimeError):
    def __init__(self, request: urllib.request.Request, failures: list[dict]):
        self.url = request.full_url
        self.method = request.get_method()
        self.failures = failures
        super().__init__(
            f"{self.method} {self.url} failed after {len(failures)} attempt(s): "
            f"{failures[-1]['message']}"
        )

    def details(self) -> dict:
        return {"url": self.url, "method": self.method, "attempts": self.failures}


@dataclass(frozen=True)
class SourceResponse:
    body: bytes
    headers: Message
    status: int
    url: str


def read_source(request: urllib.request.Request, *, limit: int = 0) -> SourceResponse:
    """Retry connection/read failures and selected transient statuses, never validation errors.

    Each request has three attempts with a 20-second socket timeout and 2/4-second
    backoff. HEAD requests never read a body; GET callers must supply a small bound.
    TLS verification, publisher URLs and normal dual-stack resolution stay intact.
    """
    if request.get_method() not in {"GET", "HEAD"}:
        raise ValueError("source discovery only supports GET and HEAD")
    if request.get_method() == "GET" and limit <= 0:
        raise ValueError("source discovery GET requires a positive read limit")
    failures = []
    for attempt in range(1, _ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(request, timeout=_TIMEOUT) as response:
                return SourceResponse(
                    body=response.read(limit) if request.get_method() == "GET" else b"",
                    headers=response.headers,
                    status=getattr(response, "status", 200),
                    url=response.geturl() if hasattr(response, "geturl") else request.full_url,
                )
        except (urllib.error.URLError, OSError, HTTPException) as error:
            reason = error.reason if isinstance(error, urllib.error.URLError) else error
            status = error.code if isinstance(error, urllib.error.HTTPError) else None
            retryable = (
                status in _RETRY_STATUSES
                if status is not None
                else not isinstance(reason, ssl.SSLError)
            )
            failures.append(
                {
                    "attempt": attempt,
                    "error_type": type(error).__name__,
                    "message": str(error),
                    "http_status": status,
                    "retryable": retryable,
                }
            )
            if isinstance(error, urllib.error.HTTPError):
                error.close()
            if not retryable or attempt == _ATTEMPTS:
                raise SourceRequestError(request, failures) from error
            delay = 2**attempt
            logger.warning(
                "%s %s attempt %s/%s failed: %s; retrying in %ss",
                request.get_method(),
                request.full_url,
                attempt,
                _ATTEMPTS,
                error,
                delay,
            )
            time.sleep(delay)
    raise AssertionError("unreachable")
