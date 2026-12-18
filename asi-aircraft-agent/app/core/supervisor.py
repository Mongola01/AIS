"""Minimal task supervision: restart a crashed task with capped backoff."""

from __future__ import annotations

import asyncio
from typing import Awaitable, Callable

from app.core.logging import get_logger

log = get_logger("supervisor")


async def supervise(name: str, factory: Callable[[], Awaitable[None]],
                    stop: asyncio.Event, backoff_initial_s: float = 0.5,
                    backoff_max_s: float = 10.0) -> None:
    """Run ``factory()`` until it returns or ``stop`` is set. Crashes are logged and retried.

    Cancellation is never swallowed: it propagates so shutdown stays prompt.
    """
    backoff = backoff_initial_s
    while not stop.is_set():
        try:
            await factory()
            return
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - supervisor must survive any task failure
            log.error("task.crashed", task=name, error=f"{type(exc).__name__}: {exc}",
                      restart_in_s=backoff)
            try:
                await asyncio.wait_for(stop.wait(), timeout=backoff)
            except asyncio.TimeoutError:
                pass
            backoff = min(backoff * 2, backoff_max_s)
