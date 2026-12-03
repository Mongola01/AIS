from app.aircraft.link_monitor import LinkMonitor
from app.domain.status import LinkState as S


def monitor():
    return LinkMonitor(connect_confirm_s=0.5, disconnect_confirm_s=1.0, data_silence_s=5.0)


def connect(m, t=0.0):
    m.report_sdk_connection(True, t)
    return m.tick(t + 0.5)


def test_starts_in_connecting():
    assert monitor().state is S.CONNECTING


def test_connection_must_be_confirmed_before_connected():
    m = monitor()
    assert m.report_sdk_connection(True, 0.0) == []
    assert m.tick(0.4) == [] and m.state is S.CONNECTING
    changes = m.tick(0.5)
    assert [(c.from_state, c.to_state, c.reason) for c in changes] == [
        (S.CONNECTING, S.CONNECTED, "sdk_connected")]


def test_single_dropped_heartbeat_does_not_flap_state():
    m = monitor()
    connect(m)
    m.note_data(10.0)                      # telemetry is flowing
    assert m.report_sdk_connection(False, 10.0) == []   # one heartbeat gap begins
    m.note_data(10.3)
    assert m.tick(10.5) == []              # still inside the 1.0 s confirmation window
    assert m.report_sdk_connection(True, 10.6) == []    # recovered before it was declared
    m.note_data(10.7)
    assert m.tick(12.0) == []
    assert m.state is S.CONNECTED


def test_sustained_sdk_disconnect_is_declared_after_confirmation():
    m = monitor()
    connect(m)
    m.note_data(10.0)
    m.report_sdk_connection(False, 10.0)
    assert m.tick(10.9) == []
    changes = m.tick(11.0)
    assert [(c.to_state, c.reason) for c in changes] == [(S.DISCONNECTED, "sdk_disconnected")]


def test_data_silence_disconnects_even_if_sdk_still_reports_connected():
    m = monitor()
    connect(m)
    m.note_data(1.0)
    assert m.tick(5.9) == []
    changes = m.tick(6.1)
    assert [(c.to_state, c.reason) for c in changes] == [(S.DISCONNECTED, "data_silence")]


def test_no_data_ever_after_connection_also_counts_as_silence():
    m = monitor()
    connect(m, 0.0)  # CONNECTED at t=0.5, no data
    assert m.tick(5.4) == []
    assert m.tick(5.6)[0].reason == "data_silence"


def test_reconnect_after_sdk_loss_needs_confirmation():
    m = monitor()
    connect(m)
    m.note_data(10.0)
    m.report_sdk_connection(False, 10.0)
    m.tick(11.0)
    assert m.state is S.DISCONNECTED
    assert m.report_sdk_connection(True, 20.0) == []
    changes = m.tick(20.5)
    assert [(c.from_state, c.to_state) for c in changes] == [(S.DISCONNECTED, S.CONNECTED)]


def test_reconnect_after_silence_requires_data_to_resume():
    m = monitor()
    connect(m)
    m.note_data(1.0)
    m.tick(7.0)
    assert m.state is S.DISCONNECTED
    assert m.tick(30.0) == []              # SDK says connected but no data: stay disconnected
    changes = m.note_data(30.1)            # data resumes
    assert [(c.from_state, c.to_state) for c in changes] == [(S.DISCONNECTED, S.CONNECTED)]


def test_repeated_loss_and_recovery_cycles():
    m = monitor()
    t = 0.0
    connect(m, t)
    for cycle in range(5):
        t += 20
        m.note_data(t)
        m.report_sdk_connection(False, t)
        m.tick(t + 1.0)
        assert m.state is S.DISCONNECTED, cycle
        t += 10
        m.report_sdk_connection(True, t)
        m.tick(t + 0.5)
        assert m.state is S.CONNECTED, cycle


def test_state_never_returns_to_connecting():
    m = monitor()
    connect(m)
    m.report_sdk_connection(False, 5.0)
    m.tick(7.0)
    assert m.state is S.DISCONNECTED
