"""Directed scenarios for assignment boundaries and regulator gaps."""

from datetime import UTC, datetime, timedelta
from unittest import TestCase

from custom_components.brewery.domain.carbonation_history import (
    AssignmentInterval,
    RegulatorSegment,
    RegulatorSetting,
    regulator_segments,
)

MONDAY = datetime(2026, 12, 21, tzinfo=UTC)
TUESDAY = MONDAY + timedelta(days=1)
WEDNESDAY = TUESDAY + timedelta(days=1)
THURSDAY = WEDNESDAY + timedelta(days=1)
FRIDAY = THURSDAY + timedelta(days=1)


class AssignmentIntervalsTest(TestCase):
    def test_closed_history_against_active_and_closed_assignments(self):
        historical = AssignmentInterval("valve-a", MONDAY, WEDNESDAY)
        active = AssignmentInterval("valve-a", WEDNESDAY)
        self.assertFalse(historical.overlaps(active))
        self.assertFalse(active.overlaps(historical))
        self.assertTrue(historical.contains(TUESDAY))
        self.assertFalse(historical.contains(WEDNESDAY))
        self.assertTrue(active.contains(WEDNESDAY))
        self.assertTrue(
            historical.overlaps(AssignmentInterval("valve-a", TUESDAY, FRIDAY))
        )
        self.assertFalse(
            historical.overlaps(AssignmentInterval("valve-b", TUESDAY, FRIDAY))
        )
        self.assertFalse(
            historical.overlaps(AssignmentInterval("valve-a", TUESDAY, TUESDAY))
        )
        with self.assertRaises(ValueError):
            AssignmentInterval("valve-a", WEDNESDAY, TUESDAY)


class RegulatorSegmentsTest(TestCase):
    def test_disconnect_and_reconnect_with_zero_setting(self):
        reconnect = RegulatorSetting(THURSDAY, 0)
        initial = RegulatorSetting(MONDAY, 1.2)
        for disconnected_at in (TUESDAY, WEDNESDAY):
            self.assertEqual(
                regulator_segments(
                    [reconnect, initial, RegulatorSetting(disconnected_at, None)],
                    until=FRIDAY,
                ),
                [
                    RegulatorSegment(MONDAY, disconnected_at, 1.2),
                    RegulatorSegment(THURSDAY, FRIDAY, 0),
                ],
            )
