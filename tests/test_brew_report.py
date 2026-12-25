"""Numerical acceptance cases for the factual brew report."""

import json
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path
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
        _entry(156, "transfer", "transfer", volume=_volume(20, 25)),
        _entry(
            158,
            "transfer",
            "sample",
            checkpoint="end",
            hydrometer={
                "instrument": "hydrometer_sg_20c",
                "value": _quantity(1.05, "sg"),
                "temperature": _quantity(20, "C"),
            },
        ),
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
        "process": json.loads(
            (
                Path(__file__).parent
                / "fixtures"
                / "process-with-separate-measurements.json"
            ).read_text()
        ),
        "instruments": [
            i
            for i in instruments
            if i["name"] in {"hydrometer_sg_20c", "refractometer_brix_atc_32"}
        ],
    }
    transfer = next(
        stage
        for stage in batch["brew"]["process"]["stages"]
        if stage["name"] == "transfer"
    )
    transfer["commands"].append(
        {
            "name": "measure_og_sample",
            "type": "measurement",
            "parameters": {"metric": "sample", "checkpoint": "end"},
            "on_stage_exit": "warn",
        }
    )
    return batch


def _batch_with_mash_water_on_heating() -> dict:
    batch = _batch()
    batch["water_plan"] = {
        "mash_water_volume": _volume(40, 20),
        "sparge_water_volume": _volume(8, 20),
        "sparge_water_reserve_volume": _volume(0, 20),
    }
    brew = batch["brew"]
    stages = brew["process"]["stages"]
    mashing = next(stage for stage in stages if stage["name"] == "mashing")
    [measurement] = [
        action
        for action in mashing["commands"]
        if action["name"] == "confirm_mash_water"
    ]
    mashing["commands"].remove(measurement)
    preparation = stages[0]
    [transition] = [
        action for action in preparation["commands"] if action.get("to") == "mashing"
    ]
    transition["to"] = "mash_water_heating"
    stages.insert(
        1,
        {
            "name": "mash_water_heating",
            "commands": [measurement, {"name": "start_mashing", "to": "mashing"}],
        },
    )
    journal = brew["journal"]
    journal[0]["to"] = "mash_water_heating"
    journal[1]["stage"] = "mash_water_heating"
    journal.insert(
        2,
        _entry(2, "mash_water_heating", "transition", id="start_mashing", to="mashing"),
    )
    return batch


class BrewReportTest(TestCase):
    def _report(self, raw: dict) -> BrewReport:
        batch = DocumentLoader().batch_payload(raw)
        brew = batch["brew"]
        assert "started_at" in brew
        return calculate_brew_report(batch, brew, _START + timedelta(hours=5))

    def test_initial_grain_uses_the_pinned_heating_transition(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        brew["process"] = json.loads(
            (SCHEMAS.parent / "data" / "process.json").read_text()
        )
        brew["journal"] = [
            _entry(2, "preparation", "transition", to="mash_water_heating", id="heat"),
        ]
        before = self._report(raw)
        self.assertIsNone(before.extract.grain_kg)
        self.assertIsNone(before.extract.boil_start.potential_kg)

        brew["journal"].extend(
            [
                _entry(
                    11,
                    "mash_water_heating",
                    "measurement",
                    id="water",
                    metric="mash_water_volume",
                    value=_volume(21, 65),
                ),
                _entry(12, "mash_water_heating", "transition", to="mashing", id="mash"),
            ]
        )
        charged = self._report(raw)
        self.assertAlmostEqual(charged.extract.grain_kg, 4.5)
        self.assertAlmostEqual(charged.extract.boil_start.potential_kg, 3.6)
        self.assertAlmostEqual(charged.volumes.mash_water_l_per_kg, 21 / 4.5)

        volume, density = _readings(74, "start", 25, 1.048)
        brew["journal"].extend(
            [
                _entry(72, "mashing", "transition", to="lautering", id="lauter"),
                {**volume, "stage": "lautering", "id": "volume"},
                _entry(
                    74,
                    "lautering",
                    "sample",
                    id="sample",
                    checkpoint="start",
                    hydrometer={
                        key: density[key]
                        for key in ("value", "temperature", "instrument")
                    },
                ),
                _entry(75, "lautering", "transition", to="pre_boil", id="heat_wort"),
            ]
        )
        measured = self._report(raw)
        durations = {row.stage: row.elapsed_seconds for row in measured.stages}
        self.assertEqual(durations["mash_water_heating"], 600)
        self.assertEqual(durations["mashing"], 3600)
        self.assertAlmostEqual(
            measured.extract.boil_start.efficiency_pct, 86.54, delta=0.01
        )
        self.assertEqual(measured.additions, [])

        additions = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        additions.append(
            {
                **additions[0],
                "name": "Delayed malt",
                "amount": _quantity(500, "g"),
                "timing": {"use": "add_to_mash", "time": _quantity(20, "min")},
            }
        )
        pending = self._report(raw)
        self.assertIsNone(pending.extract.grain_kg)
        self.assertIsNone(pending.extract.boil_start.potential_kg)
        brew["journal"].insert(
            3,
            _entry(
                32,
                "mashing",
                "ingredient_added",
                id="delayed",
                ingredient_kind="malt",
                recipe_addition_index=1,
            ),
        )
        complete = self._report(raw)
        self.assertAlmostEqual(complete.extract.grain_kg, 5)
        self.assertAlmostEqual(complete.extract.boil_start.potential_kg, 4)

        brew["journal"][3]["amount"] = _quantity(750, "g")
        corrected = self._report(raw)
        self.assertAlmostEqual(corrected.extract.grain_kg, 5.25)
        self.assertAlmostEqual(corrected.extract.boil_start.potential_kg, 4.2)
        self.assertAlmostEqual(
            corrected.extract.boil_start.efficiency_pct,
            complete.extract.boil_start.efficiency_pct * 4 / 4.2,
        )
        self.assertEqual(additions[1]["amount"], _quantity(500, "g"))

    def test_legacy_mash_transition_still_requires_a_separate_grain_fact(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        fact = brew["journal"].pop(2)
        extract = self._report(raw).extract
        self.assertIsNone(extract.grain_kg)
        self.assertIsNone(extract.boil_start.potential_kg)
        brew["journal"].insert(2, fact)
        extract = self._report(raw).extract
        self.assertAlmostEqual(extract.grain_kg, 4.5)
        self.assertAlmostEqual(extract.boil_start.potential_kg, 3.6)

    def test_completed_brew_normalizes_balances_and_uses_actual_times(self) -> None:
        raw = _batch()
        raw["brew"]["recipe"]["beerjson"]["boil"].update(
            pre_boil_size=_quantity(24, "l"),
            boil_steps=[
                {"name": "Whirlpool", "end_temperature": _quantity(80, "C")},
                {
                    "name": "Chill",
                    "chilling_type": "batch",
                    "end_temperature": _quantity(64.4, "F"),
                },
            ],
        )
        before = deepcopy(raw)
        report = self._report(raw)
        self.assertIs(report.start_before_heating, False)
        volumes, extract = report.volumes, report.extract

        self.assertEqual(raw, before)
        self.assertAlmostEqual(volumes.total_water_l, 31)
        self.assertAlmostEqual(volumes.transferred_l, 20)
        self.assertAlmostEqual(volumes.transfer_delta_l, 0)
        self.assertEqual(volumes.planned_boil_start_l, 24)
        self.assertAlmostEqual(volumes.boil_start_delta_l, 1)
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
            extract.fermenters_estimate.efficiency_pct, 72.13, delta=0.01
        )
        self.assertEqual(extract.planned_brewhouse_efficiency_pct, 72)
        self.assertAlmostEqual(extract.brewhouse_efficiency_delta_pp, 0.13, delta=0.01)
        self.assertAlmostEqual(
            extract.boil_start.extract_kg_per_kg, 0.6923, delta=0.0001
        )
        self.assertAlmostEqual(extract.boil_end.extract_kg_per_kg, 0.6858, delta=0.0001)
        self.assertAlmostEqual(
            extract.fermenters_estimate.extract_kg_per_kg, 0.5771, delta=0.0001
        )
        self.assertEqual(report.conclusion_issues, [])
        self.assertAlmostEqual(report.cooling_target_c, 18)
        self.assertEqual(report.chiller_type, raw["clarifications"]["chiller_type"])
        self.assertAlmostEqual(extract.final_density_delta.sg, -0.01, delta=0.001)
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
        [sample] = group.samples
        self.assertEqual(sample.refractometer_brix_before_wcf, 13.9)
        self.assertAlmostEqual(sample.hydrometer_plato, 13.33, delta=0.05)
        self.assertAlmostEqual(group.delta, 13.9 / sample.hydrometer_plato - 1.04)

    def test_future_and_unfinished_stages_are_distinct_from_missing_facts(self) -> None:
        raw = _batch()
        journal = raw["brew"]["journal"]
        raw["brew"]["journal"] = journal[:1]
        active = self._report(raw)
        self.assertTrue(active.conclusion_issues)
        self.assertEqual(
            {issue.reason for issue in active.conclusion_issues},
            {
                "future_stage",
                "not_applicable",
                "stage_in_progress",
            },
        )
        raw["brew"]["journal"] = [
            entry
            for entry in journal
            if entry["stage"] != "cooling" or entry["type"] == "transition"
        ]
        cooled = self._report(raw)
        self.assertIn(
            ("cooling_rate", "missing_fact", "cooling_temperatures"),
            {
                (issue.conclusion, issue.reason, issue.subject)
                for issue in cooled.conclusion_issues
            },
        )
        raw["brew"]["journal"] = [
            entry
            for entry in raw["brew"]["journal"]
            if entry["stage"] not in {"cooling", "transfer"}
        ]
        cooling = self._report(raw)
        self.assertIn(
            ("cooling_rate", "stage_in_progress"),
            {(issue.conclusion, issue.reason) for issue in cooling.conclusion_issues},
        )

    def test_wcf_availability_depends_on_actual_optical_readings_and_valid_links(
        self,
    ) -> None:
        raw = _batch()
        journal = raw["brew"]["journal"]
        optical = next(
            entry
            for entry in journal
            if entry.get("instrument") == "refractometer_brix_atc_32"
        )
        journal.remove(optical)
        report = self._report(raw)
        [issue] = report.conclusion_issues
        self.assertEqual(
            (issue.conclusion, issue.reason), ("observed_wcf", "not_applicable")
        )

        optical["value"] = _quantity(1, "brix")
        source = next(entry for entry in journal if entry["id"] == "hydro_sample")
        source["value"] = _quantity(1, "sg")
        journal.insert(journal.index(source) + 1, optical)
        [issue] = self._report(raw).conclusion_issues
        self.assertEqual(
            (issue.conclusion, issue.reason), ("observed_wcf", "unusable_pair")
        )

        del optical["paired_with"]
        [issue] = self._report(raw).conclusion_issues
        self.assertEqual(
            (issue.conclusion, issue.reason), ("observed_wcf", "missing_fact")
        )

    def test_zero_planned_efficiency_is_preserved_and_negative_is_unknown(self) -> None:
        raw = _batch()
        recipe = raw["brew"]["recipe"]["beerjson"]
        recipe["efficiency"]["brewhouse"]["value"] = 0
        extract = self._report(raw).extract
        self.assertEqual(extract.planned_brewhouse_efficiency_pct, 0)
        self.assertAlmostEqual(extract.brewhouse_efficiency_delta_pp, 72.13, delta=0.01)
        recipe["efficiency"]["brewhouse"]["value"] = -1
        report = self._report(raw)
        self.assertIsNone(report.extract.planned_brewhouse_efficiency_pct)
        self.assertIsNone(report.extract.brewhouse_efficiency_delta_pp)
        [issue] = report.conclusion_issues
        self.assertEqual(
            (issue.conclusion, issue.reason, issue.subject),
            ("efficiency_deviation", "missing_characteristics", "planned_efficiency"),
        )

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
        self.assertGreater(report.extract.boil_start.extract_kg_per_kg, 0)
        self.assertEqual(
            {(issue.reason, issue.subject) for issue in report.conclusion_issues},
            {("missing_characteristics", "extract_potential")},
        )
        self.assertEqual(
            {(issue.conclusion, issue.point) for issue in report.conclusion_issues},
            {
                ("efficiency", "boil_start"),
                ("efficiency", "boil_end"),
                ("efficiency", "fermenters"),
                ("efficiency_deviation", "fermenters"),
                ("unrecovered_mash_extract", "boil_start"),
            },
        )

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
        self.assertEqual(
            extract.boil_end.extract_kg_per_kg, baseline.boil_end.extract_kg_per_kg
        )
        self.assertEqual(
            extract.fermenters_estimate.extract_kg_per_kg,
            baseline.fermenters_estimate.extract_kg_per_kg,
        )
        self.assertAlmostEqual(extract.boil_end.potential_kg, 4.0)
        self.assertAlmostEqual(extract.fermenters_estimate.potential_kg, 4.0)
        self.assertAlmostEqual(extract.boil_added_extract_kg, 0.4)
        self.assertAlmostEqual(extract.boil_extract_balance_kg, -0.42904, delta=0.0001)

        brew["journal"][-1]["amount"] = _quantity(750, "g")
        corrected = self._report(raw).extract
        self.assertEqual(corrected.boil_start, extract.boil_start)
        self.assertAlmostEqual(corrected.boil_end.potential_kg, 4.2)
        self.assertAlmostEqual(corrected.fermenters_estimate.potential_kg, 4.2)
        self.assertAlmostEqual(corrected.boil_added_extract_kg, 0.6)
        self.assertAlmostEqual(
            corrected.boil_end.efficiency_pct,
            extract.boil_end.efficiency_pct * 4.0 / 4.2,
        )
        self.assertEqual(additions[1]["amount"], _quantity(500, "g"))

    def test_nongrain_extract_follows_checkpoint_and_journal_order(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        for stage, phase in (
            ("boil", "boil"),
            ("cooling", "cooling"),
            ("mashing", "mash"),
        ):
            process_stage = next(
                item for item in brew["process"]["stages"] if item["name"] == stage
            )
            process_stage["commands"].append(
                {
                    "name": "add_fermentable",
                    "type": "recipe_addition",
                    "parameters": {"ingredient_kind": "fermentable", "phase": phase},
                    "on_stage_exit": "warn",
                }
            )
        addition = {
            "name": "Lactose",
            "type": "sugar",
            "amount": _quantity(0, "g"),
            "timing": {"use": "add_to_boil", "time": _quantity(10, "min")},
            "yield": {"fine_grind": _quantity(100, "%")},
            "color": _quantity(0, "EBC"),
        }
        brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"].append(
            addition
        )
        fact = _entry(
            110,
            "boil",
            "ingredient_added",
            id="lactose",
            ingredient_kind="fermentable",
            recipe_addition_index=1,
            amount=_quantity(0.7, "kg"),
        )
        baseline = self._report(_batch())
        missing = self._report(raw)
        self.assertIsNone(missing.extract.boil_added_extract_kg)
        self.assertIsNone(missing.extract.boil_extract_balance_kg)
        self.assertIsNone(missing.volumes.evaporation_l_per_hour)
        self.assertEqual(
            missing.volumes.evaporation_balance_l,
            baseline.volumes.evaporation_balance_l,
        )

        brew["journal"].append(fact)
        fact["amount"]["value"] = 0
        self.assertEqual(self._report(raw).extract, baseline.extract)
        self.assertEqual(self._report(raw).volumes, baseline.volumes)
        fact["amount"]["value"] = 0.7
        report = self._report(raw)
        self.assertEqual(report.extract.boil_start, baseline.extract.boil_start)
        self.assertEqual(report.extract.grain_kg, baseline.extract.grain_kg)
        self.assertAlmostEqual(report.extract.boil_added_extract_kg, 0.7)
        self.assertAlmostEqual(report.extract.boil_end.potential_kg, 4.3)
        self.assertAlmostEqual(report.extract.fermenters_estimate.potential_kg, 4.3)
        self.assertAlmostEqual(
            report.extract.boil_extract_balance_kg,
            baseline.extract.boil_extract_balance_kg - 0.7,
        )
        self.assertEqual(
            report.volumes.evaporation_balance_l, baseline.volumes.evaporation_balance_l
        )
        self.assertIsNone(report.volumes.evaporation_l_per_hour)
        brew["journal"].pop()
        self.assertEqual(self._report(raw).extract, missing.extract)
        self.assertEqual(self._report(raw).volumes, missing.volumes)
        timing = addition.pop("timing")
        unknown_timing = self._report(raw)
        self.assertIsNone(unknown_timing.extract.boil_start.potential_kg)
        self.assertIsNone(unknown_timing.extract.extract_left_out_of_fermenters_kg)
        addition["timing"] = timing
        brew["journal"].append(fact)
        known_yield = addition.pop("yield")
        addition["yield"] = {"fine_coarse_difference": _quantity(2, "%")}
        unknown_yield = self._report(raw)
        self.assertIsNone(unknown_yield.extract.boil_added_extract_kg)
        self.assertEqual(
            unknown_yield.extract.boil_end.mass_kg, baseline.extract.boil_end.mass_kg
        )
        addition["yield"] = known_yield
        addition["yield"]["fine_grind"]["value"] = 80
        self.assertAlmostEqual(self._report(raw).extract.boil_added_extract_kg, 0.56)
        fact["occurred_at"] = _entry(132, "boil", "ingredient_added")["occurred_at"]
        after_end = self._report(raw)
        self.assertEqual(after_end.extract.boil_end, baseline.extract.boil_end)
        self.assertEqual(after_end.extract.boil_added_extract_kg, 0)
        self.assertAlmostEqual(
            after_end.extract.extract_left_out_of_fermenters_kg,
            baseline.extract.extract_left_out_of_fermenters_kg + 0.56,
        )
        journal = brew["journal"]
        end_positions = [
            index
            for index, entry in enumerate(journal)
            if entry["stage"] == "boil" and entry.get("checkpoint") == "end"
        ]
        journal.pop()
        journal.insert(end_positions[0], fact)
        before_end = self._report(raw)
        self.assertAlmostEqual(before_end.extract.boil_added_extract_kg, 0.56)
        journal.remove(fact)
        journal.insert(end_positions[0] + 1, fact)
        between = self._report(raw)
        self.assertIsNone(between.extract.boil_end.mass_kg)
        self.assertIsNotNone(between.extract.boil_end.density)
        self.assertEqual(between.volumes.boil_end_l, baseline.volumes.boil_end_l)
        journal.remove(fact)
        journal.append(fact)
        addition["timing"] = {
            "use": "add_to_boil",
            "time": _quantity(0, "sec"),
            "duration": _quantity(10, "min"),
        }
        fact.update(
            stage="cooling",
            occurred_at=_entry(135, "cooling", "ingredient_added")["occurred_at"],
        )
        cooling = self._report(raw)
        self.assertAlmostEqual(
            cooling.extract.extract_left_out_of_fermenters_kg,
            after_end.extract.extract_left_out_of_fermenters_kg,
        )
        self.assertEqual(
            cooling.volumes.evaporation_l_per_hour,
            baseline.volumes.evaporation_l_per_hour,
        )
        brew["journal"].append(
            _entry(
                157, "transfer", "transfer", id="second_transfer", volume=_volume(3, 25)
            )
        )
        split = self._report(raw)
        self.assertAlmostEqual(split.volumes.transferred_l, 23)
        self.assertEqual(
            split.extract.fermenters_estimate.density,
            cooling.extract.fermenters_estimate.density,
        )
        self.assertAlmostEqual(
            split.extract.extract_left_out_of_fermenters_kg,
            split.extract.boil_end.mass_kg
            + 0.56
            - split.extract.fermenters_estimate.mass_kg,
        )
        brew["journal"].append(
            _entry(
                156,
                "transfer",
                "top_up_water_added",
                id="changed_wort",
                volume=_volume(1, 20),
            )
        )
        incomparable = self._report(raw)
        self.assertAlmostEqual(incomparable.volumes.transferred_l, 23)
        self.assertIsNone(incomparable.extract.fermenters_estimate.density)
        self.assertIsNone(incomparable.extract.extract_left_out_of_fermenters_kg)
        brew["journal"].pop()
        brew["journal"].pop()

        addition["type"] = "extract"
        addition["timing"] = {"use": "add_to_mash", "time": _quantity(0, "sec")}
        fact.update(
            stage="mashing",
            occurred_at=_entry(20, "mashing", "ingredient_added")["occurred_at"],
        )
        early = self._report(raw)
        self.assertAlmostEqual(
            early.extract.boil_start.potential_kg,
            baseline.extract.boil_start.potential_kg + 0.56,
        )
        self.assertEqual(
            early.extract.boil_start.mass_kg, baseline.extract.boil_start.mass_kg
        )
        self.assertEqual(early.volumes.total_water_l, baseline.volumes.total_water_l)
        self.assertIsNone(early.extract.estimated_pre_boil_water_loss_kg)
        self.assertIsNone(early.extract.estimated_pre_boil_water_loss_kg_per_kg)

        brew["journal"].pop()
        early_missing = self._report(raw)
        self.assertIsNone(early_missing.extract.estimated_pre_boil_water_loss_kg)
        self.assertIsNone(early_missing.extract.estimated_pre_boil_water_loss_kg_per_kg)
        brew["journal"].append(fact)
        fact["amount"]["value"] = 0
        self.assertEqual(self._report(raw).extract, baseline.extract)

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

    def test_planned_mash_water_supplies_dependent_estimates(self) -> None:
        batch = _batch_with_mash_water_on_heating()
        journal = batch["brew"]["journal"]
        measurement = journal.pop(1)
        report = self._report(batch)
        self.assertEqual(report.volumes.mash_water_source, "plan")
        self.assertEqual(report.volumes.mash_water_l, 40)
        self.assertAlmostEqual(report.volumes.total_water_l, 50)
        self.assertAlmostEqual(report.volumes.water_yield_pct, 40)
        self.assertAlmostEqual(report.volumes.water_l_per_transferred_l, 2.5)
        self.assertIsNotNone(report.volumes.mash_water_l_per_kg)
        self.assertIsNotNone(report.extract.estimated_pre_boil_water_loss_kg)
        self.assertNotIn(
            "mash_water", {issue.subject for issue in report.conclusion_issues}
        )

        measurement["value"]["volume"] = _quantity(1e308, "gal")
        journal.insert(1, measurement)
        report = self._report(batch)
        self.assertIsNone(report.volumes.mash_water_source)
        self.assertIsNone(report.volumes.mash_water_l)
        self.assertIsNone(report.volumes.total_water_l)
        self.assertIsNone(report.extract.estimated_pre_boil_water_loss_kg)

    def test_missing_mash_water_groups_water_conclusions(self) -> None:
        raw = _batch()
        raw["brew"]["journal"] = [
            entry
            for entry in raw["brew"]["journal"]
            if entry.get("metric") != "mash_water_volume"
        ]
        report = self._report(raw)
        self.assertIsNotNone(report.extract.boil_start.mass_kg)
        self.assertIsNotNone(report.extract.boil_end.mass_kg)
        self.assertIsNone(report.volumes.mash_water_l_per_kg)
        self.assertIsNone(report.volumes.total_water_l)
        self.assertIsNone(report.volumes.water_yield_pct)
        self.assertIsNone(report.volumes.water_l_per_transferred_l)
        self.assertEqual(
            {
                issue.conclusion
                for issue in report.conclusion_issues
                if (issue.reason, issue.subject) == ("missing_fact", "mash_water")
            },
            {
                "mash_water_ratio",
                "total_water",
                "water_yield",
                "water_per_transferred_liter",
                "pre_boil_water_loss",
            },
        )

    def test_dilution_after_both_readings_invalidates_volume_density_and_pair(
        self,
    ) -> None:
        raw = _batch()
        for entry in raw["brew"]["journal"]:
            if entry["stage"] == "boil" and entry.get("checkpoint") == "end":
                entry["occurred_at"] = (_START + timedelta(minutes=99)).isoformat()
        report = self._report(raw)
        self.assertIsNone(report.volumes.evaporation_balance_l)
        self.assertEqual(report.extract.fermenters_estimate.density.sg, 1.05)
        self.assertIsNone(report.extract.boil_end.mass_kg)
        issues = {
            (issue.conclusion, issue.point): (issue.reason, issue.subject)
            for issue in report.conclusion_issues
        }
        self.assertEqual(
            issues["evaporation_balance", "boil_end"],
            ("missing_fact", "boil_end_volume"),
        )
        self.assertEqual(
            issues["evaporation_rate", "boil_end"], ("missing_fact", "boil_end_volume")
        )
        self.assertEqual(
            issues["extract_mass", "boil_end"], ("unusable_pair", "boil_end_readings")
        )

    def test_legacy_kettle_density_does_not_replace_a_missing_og(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        transfer = next(
            stage for stage in brew["process"]["stages"] if stage["name"] == "transfer"
        )
        transfer["commands"].pop()
        brew["journal"] = [
            entry for entry in brew["journal"] if entry["type"] != "sample"
        ]
        report = self._report(raw)
        self.assertIsNotNone(report.extract.boil_end.density)
        self.assertIsNotNone(report.extract.boil_end.mass_kg)
        self.assertIsNone(report.extract.fermenters_estimate.density)
        self.assertEqual(
            {
                (issue.reason, issue.subject)
                for issue in report.conclusion_issues
                if issue.conclusion in {"final_density", "density_deviation"}
            },
            {("missing_fact", "fermenter_density")},
        )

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
        self.assertIsNotNone(report.extract.fermenters_estimate.density)
        self.assertIsNone(report.extract.boil_end.mass_kg)
        self.assertIsNone(report.extract.boil_end.efficiency_pct)

    def test_latest_pre_boil_volume_does_not_replace_the_extract_pair(self) -> None:
        raw = _batch()
        baseline = self._report(raw)
        journal = raw["brew"]["journal"]
        top_up = next(
            entry for entry in journal if entry["type"] == "top_up_water_added"
        )
        top_up["occurred_at"] = _entry(77, "boil", "top_up_water_added")["occurred_at"]
        journal.append(
            _entry(
                82,
                "boil",
                "measurement",
                id="repeated_volume",
                metric="volume",
                checkpoint="start",
                value=_volume(28, 20),
            )
        )
        for entry in journal:
            if entry["stage"] == "boil" and (
                entry.get("checkpoint") == "end" or entry.get("to") == "cooling"
            ):
                entry["occurred_at"] = _entry(142, "boil", "measurement")["occurred_at"]
            elif entry["stage"] == "cooling" and entry.get("metric") == "temperature":
                if entry["value"]["unit"] == "C":
                    entry["occurred_at"] = _entry(144, "cooling", "measurement")[
                        "occurred_at"
                    ]
        report = self._report(raw)
        self.assertAlmostEqual(report.volumes.boil_start_l, 28)
        self.assertAlmostEqual(report.extract.boil_start.density.sg, 1.048)
        self.assertAlmostEqual(
            report.extract.boil_start.mass_kg, baseline.extract.boil_start.mass_kg
        )
        self.assertAlmostEqual(
            report.extract.estimated_pre_boil_water_loss_kg,
            baseline.extract.estimated_pre_boil_water_loss_kg,
        )
        self.assertAlmostEqual(report.volumes.evaporation_balance_l, 6)
        self.assertAlmostEqual(report.volumes.evaporation_l_per_hour, 6)

    def test_og_requires_a_fermenter_transfer_but_its_volume_may_be_unknown(
        self,
    ) -> None:
        raw = _batch()
        journal = raw["brew"]["journal"]
        transfer = next(entry for entry in journal if entry["type"] == "transfer")
        journal.remove(transfer)
        for withdrawal in (False, True):
            with self.subTest(withdrawal=withdrawal):
                if withdrawal:
                    journal.append(
                        _entry(
                            120,
                            "boil",
                            "transfer",
                            id="withdrawal",
                            volume=_volume(3, 20),
                        )
                    )
                report = self._report(raw)
                self.assertIsNone(report.volumes.transferred_l)
                self.assertIsNone(report.extract.fermenters_estimate.density)

        stage = next(
            stage
            for stage in raw["brew"]["process"]["stages"]
            if stage["name"] == "transfer"
        )
        command = next(
            command
            for command in stage["commands"]
            if command["name"] == "record_transfer"
        )
        command["type"] = "wort_transfer"
        transfer.pop("volume")
        transfer["yeast_index"] = None
        journal.append(transfer)
        report = self._report(raw)
        self.assertIsNone(report.volumes.transferred_l)
        self.assertEqual(report.extract.fermenters_estimate.density.sg, 1.05)
        self.assertIsNone(report.extract.fermenters_estimate.mass_kg)

    def test_evaporation_uses_volume_times_and_includes_only_intervening_top_up(
        self,
    ) -> None:
        raw = _batch()
        brew = raw["brew"]
        journal = brew["journal"]
        journal.remove(
            next(entry for entry in journal if entry["type"] == "top_up_water_added")
        )
        volume, density = [
            entry for entry in journal if entry.get("checkpoint") == "start"
        ]
        volume["occurred_at"] = _entry(70, "pre_boil", "measurement")["occurred_at"]
        volume["stage"] = density["stage"] = "pre_boil"
        stage = next(
            stage for stage in brew["process"]["stages"] if stage["name"] == "pre_boil"
        )
        stage.setdefault("commands", []).append(
            {
                "name": "measure_pre_boil_volume",
                "type": "measurement",
                "parameters": {"metric": "volume", "checkpoint": "start"},
                "on_stage_exit": "warn",
            }
        )
        index = journal.index(volume)
        journal.insert(
            index,
            _entry(
                70,
                "boil",
                "top_up_water_added",
                id="before_volume",
                volume=_volume(1, 20),
            ),
        )
        journal.insert(
            index + 2,
            _entry(
                70,
                "boil",
                "top_up_water_added",
                id="after_volume",
                volume=_volume(2, 20),
            ),
        )
        report = self._report(raw)
        self.assertAlmostEqual(report.volumes.evaporation_balance_l, 5)
        self.assertAlmostEqual(report.volumes.evaporation_l_per_hour, 5 * 60 / 62)
        self.assertAlmostEqual(report.volumes.evaporation_pct_per_hour, 20 * 60 / 62)

    def test_boil_withdrawal_keeps_the_discrepancy_and_suppresses_speed(self) -> None:
        raw = _batch()
        brew = raw["brew"]
        journal = brew["journal"]
        for entry in journal:
            if entry["stage"] == "boil" and entry.get("metric") == "volume":
                entry["value"] = _volume(
                    30 if entry["checkpoint"] == "start" else 27, 20
                )
        brew["recipe"]["beerjson"]["ingredients"]["hop_additions"] = [
            {
                "name": "Cascade",
                "alpha_acid": _quantity(5, "%"),
                "amount": _quantity(15, "g"),
                "timing": {"use": "add_to_boil", "time": _quantity(5, "min")},
            }
        ]
        journal.append(
            _entry(
                127,
                "boil",
                "ingredient_added",
                id="hops",
                ingredient_kind="hop",
                recipe_addition_index=0,
            )
        )
        journal.append(
            _entry(
                128,
                "boil",
                "sample",
                id="small_sample",
                hydrometer={
                    "instrument": "hydrometer_sg_20c",
                    "value": _quantity(1.052, "sg"),
                    "temperature": _quantity(20, "C"),
                },
            )
        )
        normal = self._report(raw)
        self.assertAlmostEqual(normal.volumes.evaporation_balance_l, 5)
        self.assertAlmostEqual(normal.volumes.evaporation_l_per_hour, 5)

        journal.append(
            _entry(129, "boil", "transfer", id="withdrawal", volume=_volume(3, 20))
        )
        withdrawal = self._report(raw)
        self.assertAlmostEqual(withdrawal.volumes.evaporation_balance_l, 5)
        self.assertIsNone(withdrawal.volumes.evaporation_l_per_hour)
        self.assertIsNone(withdrawal.volumes.evaporation_pct_per_hour)
        self.assertEqual(withdrawal.extract.boil_end, normal.extract.boil_end)

    def test_equal_volume_times_keep_the_balance_without_physical_rate(self) -> None:
        raw = _batch()
        journal = raw["brew"]["journal"]
        top_up = next(
            entry for entry in journal if entry["type"] == "top_up_water_added"
        )
        end = next(
            entry
            for entry in journal
            if entry["stage"] == "boil"
            and entry.get("checkpoint") == "end"
            and entry.get("metric") == "volume"
        )
        top_up["occurred_at"] = end["occurred_at"] = _entry(72, "boil", "measurement")[
            "occurred_at"
        ]
        report = self._report(raw)
        self.assertAlmostEqual(report.volumes.evaporation_balance_l, 5)
        self.assertIsNone(report.volumes.evaporation_l_per_hour)
        self.assertIsNone(report.volumes.evaporation_pct_per_hour)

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
                self.assertEqual(report.extract.fermenters_estimate.density.sg, 1.05)
                if liters == 30:
                    self.assertIsNone(report.volumes.evaporation_l_per_hour)
                    self.assertIsNone(report.volumes.evaporation_pct_per_hour)
                self.assertEqual(report.extract.boil_end.mass_kg, extract)
                self.assertEqual(report.extract.boil_end.extract_kg_per_kg, extract)
