"""Link monitoring with hysteresis.

Pure logic: the caller passes ``now`` (monotonic seconds), so behaviour is deterministic
and unit-testable. Two independent evidence sources:

* the SDK's connection report (heartbeat based), and
* data silence (no telemetry sample at all for ``data_silence_s``).

State rules:

* CONNECTING/DISCONNECTED -> CONNECTED when the SDK has reported "connected" continuously
  for ``connect_confirm_s``; after a data-silence loss, data must also have resumed.
* CONNECTED -> DISCONNECTED when the SDK has reported "disconnected" continuously for
  ``disconnect_confirm_s`` (a single dropped heartbeat does not flap the state), or when
  data has been silent for ``data_silence_s`` even though the SDK still says connected.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.domain.status import LinkState


@dataclass(frozen=True)
class LinkChange:
    from_state: LinkState
    to_state: LinkState
    reason: str
    at_mono: float


class LinkMonitor:
    def __init__(self, connect_confirm_s: float, disconnect_confirm_s: float,
                 data_silence_s: float) -> None:
        self._connect_confirm = connect_confirm_s
        self._disconnect_confirm = disconnect_confirm_s
        self._silence = data_silence_s
        self.state = LinkState.CONNECTING
        self.reason: str | None = None
        self._sdk_connected: bool | None = None
        self._sdk_since = 0.0
        self._last_data: float | None = None
        self._connected_since = 0.0
        self._lost_at = 0.0
        self._lost_by_silence = False

    def report_sdk_connection(self, connected: bool, now: float) -> list[LinkChange]:
        if connected != self._sdk_connected:
            self._sdk_connected = connected
            self._sdk_since = now
        return self.tick(now)

    def note_data(self, now: float) -> list[LinkChange]:
        self._last_data = now
        return self.tick(now)

    def tick(self, now: float) -> list[LinkChange]:
        if self.state is not LinkState.CONNECTED:
            if self._sdk_connected and now - self._sdk_since >= self._connect_confirm:
                data_ok = (not self._lost_by_silence
                           or (self._last_data is not None and self._last_data > self._lost_at))
                if data_ok:
                    return [self._go(LinkState.CONNECTED, "sdk_connected", now)]
            return []
        # CONNECTED
        if self._sdk_connected is False and now - self._sdk_since >= self._disconnect_confirm:
            return [self._go(LinkState.DISCONNECTED, "sdk_disconnected", now)]
        reference = max(self._last_data if self._last_data is not None else float("-inf"),
                        self._connected_since)
        if now - reference > self._silence:
            self._lost_by_silence = True
            return [self._go(LinkState.DISCONNECTED, "data_silence", now)]
        return []

    def _go(self, to: LinkState, reason: str, now: float) -> LinkChange:
        change = LinkChange(self.state, to, reason, now)
        self.state = to
        self.reason = reason
        if to is LinkState.CONNECTED:
            self._connected_since = now
            self._lost_by_silence = False
        else:
            self._lost_at = now
            if reason != "data_silence":
                self._lost_by_silence = False
        return change
