"""Command executors. ``Px4FlightExecutor`` sends one guarded mode request to PX4 and
reports success only after (1) PX4 accepted the request and (2) telemetry shows the
expected flight mode. Anything else is a failure with a reason; a timeout is reported as
such because the outcome is not known."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Protocol

from app.commands.policy import VehicleState


@dataclass(frozen=True)
class ExecutionResult:
    ok: bool
    code: str
    detail: str = ""


class CommandExecutor(Protocol):
    async def execute(self, action: str, expect_mode: str | None) -> ExecutionResult: ...


class Px4FlightExecutor:
    def __init__(self, actions_provider: Callable[[], Any], state_provider: Callable[[], VehicleState | None],
                 *, execution_timeout_s: float, confirm_timeout_s: float, poll_s: float = 0.2,
                 max_state_age_s: float = 3.0) -> None:
        self._actions = actions_provider
        self._state = state_provider
        self.execution_timeout_s = execution_timeout_s
        self.confirm_timeout_s = confirm_timeout_s
        self.poll_s = poll_s
        self.max_state_age_s = max_state_age_s

    async def execute(self, action: str, expect_mode: str | None) -> ExecutionResult:
        actions = self._actions()
        if actions is None:
            return ExecutionResult(False, "px4_unavailable")
        try:
            outcome = await asyncio.wait_for(actions.request(action), self.execution_timeout_s)
        except TimeoutError:
            return ExecutionResult(False, "execution_timeout",
                                   "PX4 did not acknowledge in time; outcome unknown")
        if not outcome.ok:
            return ExecutionResult(False, outcome.code, outcome.detail)
        if expect_mode is None:
            return ExecutionResult(True, "accepted")
        deadline = time.monotonic() + self.confirm_timeout_s
        while True:
            state = self._state()
            if state is not None and state.link_connected and state.flight_mode == expect_mode \
                    and (datetime.now(timezone.utc) - state.at).total_seconds() <= self.max_state_age_s:
                return ExecutionResult(True, "confirmed", f"flight mode {expect_mode}")
            if time.monotonic() >= deadline:
                seen = state.flight_mode if state else None
                return ExecutionResult(False, "mode_not_confirmed",
                                       f"expected {expect_mode}, telemetry shows {seen}")
            await asyncio.sleep(self.poll_s)


@dataclass
class MockExecutor:
    """Test/simulation executor: records calls, returns scripted results."""

    results: list[ExecutionResult] = field(default_factory=list)
    calls: list[tuple[str, str | None]] = field(default_factory=list)
    delay_s: float = 0.0
    default: ExecutionResult = field(default_factory=lambda: ExecutionResult(True, "confirmed"))

    async def execute(self, action: str, expect_mode: str | None) -> ExecutionResult:
        self.calls.append((action, expect_mode))
        if self.delay_s:
            await asyncio.sleep(self.delay_s)
        return self.results.pop(0) if self.results else self.default
