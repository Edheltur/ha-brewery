"""Numerical acceptance cases for the factual brew report."""

import json
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from unittest import TestCase

from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.efsm.brew_report import (
    BrewReport,
    calculate_brew_report,
)
from custom_components.brewery.domain.tempered_volumes import recalculate_volume_l
from scripts.catalog_validation.schemas import SCHEMAS

_START = datetime(2026, 12, 9, 10, tzinfo=UTC)


def _quantity(value: float, unit: str) -> dict[str, object]:
    return {"value": value, "unit": unit}


def _volume(liters_at_20: float, temperature: float) -> dict[str, object]:
    return {
        "volume": _quantity(recalculate_volume_l(liters_at_20, 20, temperature), "l"),
        "temperature": _quantity(temperature, "C"),
    }


def _entry(minute: int, stage: str, kind: str, **fields: object) -> dict[str, object]:
    return {
        "stage": stage,
        "type": kind,
        "occurred_at": (_START + timedelta(minutes=minute)).isoformat(),
        **fields,
    }


def _readings(
    minute: int, checkpoint: str, liters: float, sg: float
) -> list[dict[str, object]]:
    return [
        _entry(
            minute,
            "boil",
            "measurement",
            metric="volume",
            value=_volume(liters, 100),
            checkpoint=checkpoint,
        ),
        _entry(
            minute,
            "boil",
            "measurement",
            metric="density",
            value=_quantity(sg, "sg"),
            checkpoint=checkpoint,
            instrument="hydrometer_sg_20c",
            temperature=_quantity(20, "C"),
        ),
    ]


def _example(name: str) -> dict:
    return json.loads((SCHEMAS / f"{name}.json").read_text())["examples"][0]


def _batch() -> dict:
    recipe = _example("recipe")
    recipe["beerjson"].update(
        boil={"boil_time": _quantity(60, "min")},
        original_gravity=_quantity(1.06, "sg"),
    )
    data = SCHEMAS.parent / "data"
    instruments = json.loads((data / "instruments.json").read_text())["profiles"]
    entries = [
        _entry(1, "preparation", "transition", to="mashing"),
        _entry(
            2,
            "mashing",
            "measurement",
            metric="mash_water_volume",
            value=_volume(21, 65),
        ),
        _entry(
            3,
            "mashing",
            "ingredient_added",
            ingredient_kind="malt",
            recipe_addition_index=0,
        ),
        _entry(4, "mashing", "measurement", metric="ph", value=_quantity(5.5, "pH")),
        _entry(
            5,
            "mashing",
            "ingredient_added",
            ingredient_kind="acid",
            ingredient="citric_acid",
            amount=_quantity(500, "mg"),
        ),
        _entry(61, "mashing", "transition", to="lautering"),
        _entry(65, "lautering", "sparge_water_added", volume=_volume(8, 80)),
        _entry(70, "lautering", "transition", to="pre_boil"),
        _entry(72, "pre_boil", "transition", to="boil"),
        *_readings(72, "start", 25, 1.048),
        _entry(73, "boil", "boil_conditions", power_w=2400, lid_open=True),
        _entry(100, "boil", "top_up_water_added", volume=_volume(2, 20)),
        _entry(131, "boil", "boil_conditions", power_w=0, lid_open=False),
        _entry(
            131,
            "boil",
            "measurement",
            id="hydro_sample",
            metric="density",
            value=_quantity(1.054, "sg"),
            instrument="hydrometer_sg_20c",
            temperature=_quantity(20, "C"),
        ),
        _entry(
            132,
            "boil",
            "measurement",
            metric="density",
            value=_quantity(13.9, "brix"),
            instrument="refractometer_brix_atc_32",
            temperature=_quantity(20, "C"),
            paired_with="hydro_sample",
        ),
        *_readings(132, "end", 22, 1.054),
        _entry(132, "boil", "transition", to="cooling"),
        _entry(
            154,
            "cooling",
            "measurement",
            metric="temperature",
            value=_quantity(68, "F"),
        ),
        _entry(
            134,
            "cooling",
            "measurement",
            metric="temperature",
            value=_quantity(80, "C"),
        ),
        _entry(155, "cooling", "transition", to="transfer"),
        _entry(156, "transfer", "transfer", volume=_volume(12, 25)),
        _entry(157, "transfer", "transfer", volume=_volume(8, 24)),
        _entry(
            160,
            "transfer",
            "measurement",
            metric="volume",
            checkpoint="end",
            value=_volume(0, 20),
        ),
        _entry(161, "transfer", "transition", to="completed"),
    ]
    batch = _example("batch")
    batch["brew"] = {
        "started_at": _START.isoformat(),
        "planned_at": _START.isoformat(),
        "recipe": recipe,
        "journal": [
            {"id": f"entry_{index}", **entry} for index, entry in enumerate(entries)
        ],
        "process": json.loads((data / "process.json").read_text()),
        "instruments": [
            i
            for i in instruments
            if i["name"] in {"hydrometer_sg_20c", "refractometer_brix_atc_32"}
        ],
    }
    return batch


class BrewReportTest(TestCase):
    def _report(self, raw: dict) -> BrewReport:
        batch = DocumentLoader().batch_payload(raw)
        brew = batch["brew"]
        assert "started_at" in brew
        return calculate_brew_report(batch, brew, _START + timedelta(hours=5))

    def test_completed_brew_normalizes_balances_and_uses_actual_times(self) -> None:
        raw = _batch()
        before = deepcopy(raw)
        report = self._report(raw)
        volumes, extract = report.volumes, report.extract

        self.assertEqual(raw, before)
        self.assertAlmostEqual(volumes.total_water_l, 31)
        self.assertAlmostEqual(volumes.transferred_l, 20)
        self.assertAlmostEqual(volumes.transfer_delta_l, 0)
        self.assertAlmostEqual(volumes.evaporation_balance_l, 5)
        self.assertAlmostEqual(volumes.evaporation_l_per_hour, 5)
        self.assertAlmostEqual(volumes.evaporation_pct_per_hour, 20)
        self.assertAlmostEqual(volumes.mash_water_l_per_kg, 21 / 4.5)
        self.assertAlmostEqual(volumes.water_l_per_transferred_l, 31 / 20)
        self.assertEqual(volumes.residual_l, 0)

        self.assertAlmostEqual(extract.boil_start.potential_kg, 3.6)
        self.assertAlmostEqual(extract.boil_start.mass_kg, 3.11544, delta=0.0001)
        self.assertAlmostEqual(
            extract.estimated_pre_boil_water_loss_kg, 5.91049, delta=0.0001
        )
        self.assertAlmostEqual(
            extract.estimated_pre_boil_water_loss_kg_per_kg, 5.91049 / 4.5, delta=0.0001
        )
        self.assertAlmostEqual(extract.boil_start.efficiency_pct, 86.54, delta=0.01)
        self.assertAlmostEqual(extract.boil_end.efficiency_pct, 85.73, delta=0.01)
        self.assertAlmostEqual(
            extract.fermenters_estimate.efficiency_pct, 77.94, delta=0.01
        )
        self.assertAlmostEqual(extract.final_density_delta.sg, -0.006, delta=0.001)
        self.assertLess(extract.boil_extract_balance_kg, 0)

        self.assertEqual(report.elapsed_seconds, 161 * 60)
        boil = next(stage for stage in report.stages if stage.stage == "boil")
        self.assertEqual(
            (boil.elapsed_seconds, boil.planned_seconds, boil.delta_seconds),
            (3600, 3600, 0),
        )
        self.assertEqual(report.cooling_c_per_minute, 3)
        self.assertTrue(report.use_prechiller)
        self.assertEqual(report.ph[0].ph, 5.5)
        self.assertEqual(report.additions[1]["ingredient_kind"], "acid")
        self.assertEqual(
            [entry["power_w"] for entry in report.boil_conditions], [2400, 0]
        )
        self.assertFalse(report.boil_conditions[-1]["lid_open"])
        [group] = report.wcf
        self.assertEqual((group.applied_wcf, group.count), (1.04, 1))
        self.assertAlmostEqual(group.average, 1.04, delta=0.02)

    def test_yield_difference_alone_does_not_invent_potential(self) -> None:
        raw = _batch()
        additions = raw["brew"]["recipe"]["beerjson"]["ingredients"][
            "fermentable_additions"
        ]
        additions[0]["yield"] = {"fine_coarse_difference": _quantity(2, "%")}
        report = self._report(raw)
        self.assertIsNone(report.extract.boil_start.efficiency_pct)
        self.assertGreater(report.extract.boil_start.mass_kg, 0)
        self.assertIsNotNone(report.extract.boil_extract_balance_kg)

    def test_confirmed_late_fermentable_changes_only_later_potential_and_balance(
        self,
    ) -> None:
        raw = _batch()
        brew = raw["brew"]
        additions = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        additions.append(
            {
                **additions[0],
                "name": "Late malt",
                "amount": _quantity(500, "g"),
                "timing": {"use": "add_to_boil"},
                "yield": {"potential": _quantity(1.03696, "sg")},
            }
        )
        brew["journal"].append(
            _entry(
                110,
                "boil",
                "ingredient_added",
                id="late_malt",
                ingredient_kind="malt",
                recipe_addition_index=1,
            )
        )
        baseline = self._report(_batch()).extract
        extract = self._report(raw).extract
        self.assertAlmostEqual(extract.grain_kg, 4.5)
        self.assertEqual(extract.boil_start, baseline.boil_start)
        self.assertAlmostEqual(extract.boil_end.potential_kg, 4.0)
        self.assertAlmostEqual(extract.fermenters_estimate.potential_kg, 4.0)
        self.assertAlmostEqual(extract.boil_added_extract_kg, 0.4)
        self.assertAlmostEqual(extract.boil_extract_balance_kg, -0.42904, delta=0.0001)

    def test_unconfirmed_late_fermentable_preserves_independent_measurements(
        self,
    ) -> None:
        baseline = self._report(_batch()).extract
        for kind in ("sugar", "dry extract"):
            with self.subTest(kind=kind):
                raw = _batch()
                additions = raw["brew"]["recipe"]["beerjson"]["ingredients"][
                    "fermentable_additions"
                ]
                additions.append(
                    {
                        "name": kind,
                        "type": kind,
                        "amount": _quantity(500, "g"),
                        "timing": {"use": "add_to_boil"},
                        "yield": {"fine_grind": _quantity(100, "%")},
                        "color": _quantity(0, "EBC"),
                    }
                )
                extract = self._report(raw).extract
                self.assertEqual(extract.boil_start, baseline.boil_start)
                self.assertEqual(extract.boil_end.mass_kg, baseline.boil_end.mass_kg)
                self.assertEqual(
                    extract.fermenters_estimate.mass_kg,
                    baseline.fermenters_estimate.mass_kg,
                )
                self.assertIsNone(extract.boil_end.efficiency_pct)
                self.assertIsNone(extract.fermenters_estimate.efficiency_pct)
                self.assertIsNone(extract.boil_extract_balance_kg)
                self.assertIsNone(extract.boil_added_extract_kg)

    def test_late_hop_preserves_end_volume_but_invalidates_extract_pair(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        brew["recipe"]["beerjson"]["ingredients"]["hop_additions"] = [
            {
                "name": "Cascade",
                "alpha_acid": _quantity(5, "%"),
                "amount": _quantity(15, "g"),
                "timing": {"use": "add_to_boil", "time": _quantity(0, "min")},
            }
        ]
        journal = brew["journal"]
        index = next(
            i
            for i, entry in enumerate(journal)
            if entry["type"] == "transition" and entry["stage"] == "boil"
        )
        journal.insert(
            index,
            _entry(
                132,
                "boil",
                "ingredient_added",
                id="late_hop",
                ingredient_kind="hop",
                recipe_addition_index=0,
            ),
        )
        report = self._report(raw)
        self.assertAlmostEqual(report.volumes.boil_end_l, 22)
        self.assertAlmostEqual(report.volumes.evaporation_balance_l, 5)
        self.assertIsNone(report.extract.boil_end.mass_kg)
        self.assertIsNone(report.extract.boil_end.efficiency_pct)

    def test_end_readings_across_dilution_are_not_an_extract_pair(self) -> None:
        raw = _batch()
        end_volume = next(
            entry
            for entry in raw["brew"]["journal"]
            if entry.get("checkpoint") == "end"
            and entry["stage"] == "boil"
            and entry.get("metric") == "volume"
        )
        end_volume["occurred_at"] = (_START + timedelta(minutes=99)).isoformat()
        report = self._report(raw)
        self.assertIsNone(report.volumes.boil_end_l)
        self.assertIsNotNone(report.extract.boil_end.density)
        self.assertIsNone(report.extract.boil_end.mass_kg)
        self.assertIsNone(report.extract.boil_end.efficiency_pct)

    def test_volume_balance_survives_without_boundary_density(self) -> None:
        for liters, evaporation, extract in (
            (30, -3, None),
            (0, 27, 0),
            (None, None, None),
        ):
            with self.subTest(liters=liters):
                raw = _batch()
                journal = raw["brew"]["journal"]
                density = next(
                    entry
                    for entry in journal
                    if entry.get("metric") == "density"
                    and entry.get("checkpoint") == "end"
                )
                density.pop("checkpoint")
                volume = next(
                    entry
                    for entry in journal
                    if entry.get("metric") == "volume"
                    and entry.get("checkpoint") == "end"
                    and entry["stage"] == "boil"
                )
                if liters is None:
                    journal.remove(volume)
                else:
                    volume["value"] = _volume(liters, 20)
                report = self._report(raw)
                self.assertEqual(report.volumes.boil_end_l, liters)
                self.assertAlmostEqual(
                    report.volumes.evaporation_balance_l, evaporation
                )
                self.assertIsNone(report.extract.boil_end.density)
                self.assertEqual(report.extract.boil_end.mass_kg, extract)
