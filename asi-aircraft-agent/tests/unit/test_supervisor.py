import asyncio

import pytest

from app.core.supervisor import supervise


async def test_crashed_task_is_restarted_then_completes():
    calls = []

    async def flaky():
        calls.append(1)
        if len(calls) < 3:
            raise RuntimeError("boom")

    await asyncio.wait_for(supervise("t", flaky, asyncio.Event(), backoff_initial_s=0.01), 2)
    assert len(calls) == 3


async def test_stop_event_ends_supervision_during_backoff():
    stop = asyncio.Event()

    async def always_fails():
        raise RuntimeError("boom")

    task = asyncio.create_task(supervise("t", always_fails, stop, backoff_initial_s=5.0))
    await asyncio.sleep(0.05)
    stop.set()
    await asyncio.wait_for(task, 1.0)


async def test_cancellation_is_not_swallowed():
    async def forever():
        await asyncio.sleep(60)

    task = asyncio.create_task(supervise("t", forever, asyncio.Event()))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
