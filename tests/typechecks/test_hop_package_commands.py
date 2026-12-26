"""Verify the generated Python contract and its required mutation revision."""

from typing import assert_type, get_type_hints
from unittest import TestCase

from custom_components.brewery.models.generated.websocket import (
    BreweryHopPackagesDelete,
    BreweryHopPackagesUpdate,
    HopPackageResult,
    HopPackageRevision,
)


def check_update(command: BreweryHopPackagesUpdate) -> None:
    assert_type(command["request"]["expected_revision"], HopPackageRevision)
    assert_type(command["result"], HopPackageResult)


def check_delete(command: BreweryHopPackagesDelete) -> None:
    assert_type(command["request"]["expected_revision"], HopPackageRevision)
    assert_type(command["result"], None)


class HopPackageCommandModelTest(TestCase):
    def test_revision_is_required_in_both_generated_requests(self) -> None:
        for command in (BreweryHopPackagesUpdate, BreweryHopPackagesDelete):
            with self.subTest(command=command.__name__):
                request = get_type_hints(command)["request"]
                self.assertIn("expected_revision", request.__required_keys__)
