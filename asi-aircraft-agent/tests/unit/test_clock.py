from datetime import timezone

from app.core.clock import ClockQuality, ManualClock, SystemClock


def test_normal_time_passage_keeps_quality_ok():
    c = ManualClock()
    c.advance(100)
    assert c.quality() is ClockQuality.OK


def test_wall_clock_jump_is_flagged_and_monotonic_is_unaffected():
    c = ManualClock()
    before = c.monotonic()
    c.jump_wall(-3600)
    assert c.quality() is ClockQuality.JUMPED
    assert c.monotonic() == before


def test_small_wall_adjustment_below_threshold_is_ignored():
    c = ManualClock(jump_threshold_s=1.0)
    c.jump_wall(0.2)
    assert c.quality() is ClockQuality.OK


def test_jump_flag_is_sticky_after_detection():
    c = ManualClock()
    c.jump_wall(10)
    assert c.quality() is ClockQuality.JUMPED
    c.advance(5)
    assert c.quality() is ClockQuality.JUMPED


def test_utc_timestamps_are_timezone_aware():
    assert ManualClock().utc_now().tzinfo is timezone.utc
    assert SystemClock().utc_now().tzinfo is timezone.utc


def test_system_clock_monotonic_does_not_go_backwards():
    c = SystemClock()
    a = c.monotonic()
    assert c.monotonic() >= a
