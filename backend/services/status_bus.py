"""Per-request progress reporting for scaffold operations.

The unified agent endpoint runs an operation in a worker thread and wants
fine-grained progress ("Searching papers…", "Reading paper full text…") from
deep inside operation_service / text_agent without threading a callback through
every function signature. This module holds a thread-local callback: the worker
thread registers it once, any code on that thread calls emit_status(), and
requests without a listener (the legacy non-streaming endpoint, background
jobs) no-op silently.
"""

import threading

_local = threading.local()


def set_status_callback(cb) -> None:
    """Register `cb(text: str)` as this thread's status listener."""
    _local.cb = cb


def clear_status_callback() -> None:
    _local.cb = None


def emit_status(text: str) -> None:
    """Report a progress step. Safe to call from any thread; no-ops when the
    current thread has no registered listener."""
    cb = getattr(_local, "cb", None)
    if cb:
        try:
            cb(text)
        except Exception:
            pass  # Progress reporting must never break the operation itself.
