from datetime import date, datetime, timedelta, timezone
import json
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

from app.onetable_ordering import scheduled_slots


def window(start, end):
    return {"open": start, "close": end}


class ScheduledSlotsTests(TestCase):
    def setUp(self):
        self.now = datetime(2026, 1, 5, 10, tzinfo=timezone.utc)  # Monday
        self.tenant = SimpleNamespace(
            id=1, timezone="Europe/London", scheduled_ordering_enabled=True,
            ordering_mode="automatic", opening_hours=None,
            ordering_service_hours={"monday": window("10:00", "11:00")},
        )
        self.session = Mock()
        self.session.exec.return_value.first.return_value = None
        self.session.exec.return_value.all.return_value = []

    def slots(self, **kwargs):
        return scheduled_slots(self.session, self.tenant, now=self.now, **kwargs)

    def test_requires_opt_in_and_automatic_mode(self):
        for enabled, mode in [(False, "automatic"), (True, "activation_pin"), (True, "menu_only")]:
            self.tenant.scheduled_ordering_enabled = enabled
            self.tenant.ordering_mode = mode
            self.assertEqual(self.slots(), [])
        self.session.exec.assert_not_called()

    def test_no_unconfigured_or_invalid_service(self):
        for hours in (None, {}, {"monday": window("bad", "11:00")},
                      {"monday": window("10:00+01:00", "11:00")},
                      {"monday": window("10:00", "10:00")}):
            with self.subTest(hours=hours):
                self.tenant.ordering_service_hours = hours
                self.assertEqual(self.slots(), [])
        self.tenant.ordering_service_hours = None
        self.tenant.opening_hours = "invalid json"
        self.assertEqual(self.slots(), [])

    def test_quarter_hour_rounding_and_24_hour_limit(self):
        self.tenant.ordering_service_hours = {
            "monday": window("10:00", "10:45"), "tuesday": window("10:00", "11:00")
        }
        expected = [
            "2026-01-05T10:15:00+00:00", "2026-01-05T10:30:00+00:00",
            "2026-01-06T10:00:00+00:00",
        ]
        self.assertEqual(self.slots(), expected)
        self.now += timedelta(microseconds=1)
        self.assertEqual(self.slots(), expected[1:])

    def test_closed_now_future_opening_only_and_overnight(self):
        self.tenant.ordering_service_hours = None
        self.tenant.opening_hours = json.dumps({"monday": window("23:45", "00:30")})
        self.assertEqual(self.slots(), [
            "2026-01-05T23:45:00+00:00", "2026-01-06T00:00:00+00:00",
            "2026-01-06T00:15:00+00:00",
        ])

    def test_special_hours_intersect_service_and_cache_each_date(self):
        special = SimpleNamespace(
            id=1, date_from=self.now.date(), date_to=self.now.date(), closed=False,
            opening_hours=json.dumps({"monday": window("10:30", "12:00")}),
        )
        self.session.exec.return_value.all.return_value = [special]
        self.assertEqual(self.slots(), ["2026-01-05T10:30:00+00:00", "2026-01-05T10:45:00+00:00"])
        # Baseline and exception queries for each day, including overnight lookback.
        self.assertEqual(self.session.exec.call_count, 6)

    def test_pauses_and_disabled_point(self):
        self.tenant.ordering_paused = True
        self.assertEqual(self.slots(), [])
        self.tenant.ordering_paused = False
        location = SimpleNamespace(id=2, is_active=True, ordering_paused=True, ordering_pause_reason=None)
        self.assertEqual(self.slots(location=location), [])
        self.assertEqual(self.slots(point=SimpleNamespace(id=3, is_ordering_enabled=False)), [])
        self.session.exec.assert_not_called()

    @patch("app.onetable_ordering.location_svc.date_override")
    def test_location_closed_today_can_schedule_tomorrow(self, override):
        location = SimpleNamespace(id=2, is_active=True, ordering_paused=False, hours_mode="inherit")
        override.side_effect = lambda session, loc, day: SimpleNamespace(
            is_closed=day == date(2026, 1, 5), ordering_hours=None
        )
        self.tenant.ordering_service_hours["tuesday"] = window("09:45", "10:00")
        self.assertEqual(self.slots(location=location), ["2026-01-06T09:45:00+00:00"])
        self.assertEqual(override.call_count, 2)

    @patch("app.onetable_ordering.latest_kds_pulse_at")
    def test_kds_checked_once_at_request_time_per_search(self, pulse):
        self.tenant.require_kds_online = True
        pulse.return_value = self.now
        self.assertEqual(len(self.slots()), 3)
        pulse.assert_called_once_with(1)
        pulse.return_value = self.now - timedelta(minutes=5)
        self.assertEqual(self.slots(), [])

    def test_spring_gap(self):
        self.now = datetime(2026, 3, 29, 0, 30, tzinfo=timezone.utc)
        self.tenant.ordering_service_hours = {"sunday": window("00:30", "02:15")}
        self.assertEqual(self.slots(), ["2026-03-29T00:45:00+00:00", "2026-03-29T02:00:00+01:00"])

    def test_autumn_repeated_hour_has_distinct_offsets(self):
        self.now = datetime(2026, 10, 24, 23, 45, tzinfo=timezone.utc)
        self.tenant.ordering_service_hours = {"sunday": window("01:00", "01:15")}
        self.assertEqual(self.slots(), ["2026-10-25T01:00:00+01:00", "2026-10-25T01:00:00+00:00"])
