"""Acceptance scenarios for pre-boil context selection and extract balance."""

import json
from copy import deepcopy
from dataclasses import replace
from unittest import TestCase

from brew_fixtures import (
    completed_brew_batch,
    journal_entry,
    quantity,
    tempered_volume_at,
)

from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.density import DensityUnavailable, extract_from_sg
from custom_components.brewery.domain.efsm.pre_boil_context import (
    ContextIssue,
    KettlePlan,
    build_pre_boil_context,
)
from custom_components.brewery.domain.tempered_volumes import WATER_DENSITY_AT_20_C
from scripts.catalog_validation.schemas import SCHEMAS

_PLAN = KettlePlan(
    pre_boil_l=29, post_boil_l=25, post_boil_sg=1.060, boiling_c=99, chiller="plate"
)


def _volume(
    minute=70, liters=31, ident="volume", stage="lautering", checkpoint="start"
):
    return journal_entry(
        minute,
        stage,
        "measurement",
        id=ident,
        metric="volume",
        value=tempered_volume_at(liters, 80),
        checkpoint=checkpoint,
    )


def _sample(minute=71, ident="sg", stage="lautering", temperature=20):
    return journal_entry(
        minute,
        stage,
        "sample",
        id=ident,
        checkpoint="start",
        hydrometer={
            "instrument": "hydrometer_sg_20c",
            "value": quantity(1.05, "sg"),
            "temperature": quantity(temperature, "C"),
        },
    )


def _ph(minute=72, stage="pre_boil", ident="ph"):
    return journal_entry(
        minute,
        stage,
        "sample",
        id=ident,
        ph={"instrument": "ph818", "value": quantity(5.5, "pH")},
    )


def _water(minute=73):
    return journal_entry(
        minute,
        "boil",
        "top_up_water_added",
        id="water",
        volume=tempered_volume_at(2, 80),
    )


def _lactose():
    return {
        "name": "Lactose",
        "type": "sugar",
        "amount": quantity(1, "kg"),
        "timing": {"use": "add_to_boil", "time": quantity(10, "min")},
        "yield": {"fine_grind": quantity(80, "%")},
        "color": quantity(0, "EBC"),
    }


def _addition(index, minute=73, grams=500, stage="boil"):
    return journal_entry(
        minute,
        stage,
        "ingredient_added",
        id="lactose",
        ingredient_kind="fermentable",
        recipe_addition_index=index,
        amount=quantity(grams, "g"),
    )


class PreBoilContextTest(TestCase):
    def setUp(self):
        self.raw = completed_brew_batch()
        self.brew = self.raw["brew"]
        data = SCHEMAS.parent / "data"
        self.brew["process"] = json.loads((data / "process.json").read_text())
        ph_profiles = json.loads((data / "instruments.json").read_text())["profiles"]
        self.brew["instruments"].extend(
            profile for profile in ph_profiles if profile["name"] == "ph818"
        )

    def context(self, *entries, plan=_PLAN):
        self.brew["journal"] = list(entries)
        batch = DocumentLoader().batch_payload(self.raw)
        brew = batch["brew"]
        assert "started_at" in brew
        snapshot = deepcopy(brew)
        result = build_pre_boil_context(brew, plan)
        self.assertEqual(brew, snapshot)
        return result

    def add_lactose(self, addition):
        ingredients = self.brew["recipe"]["beerjson"]["ingredients"][
            "fermentable_additions"
        ]
        ingredients.append(addition)
        return len(ingredients) - 1

    def assert_extract(self, context, initial_l, extra_kg=0):
        sg = context.post_boil_density.value
        end_l = context.post_boil_volume.value
        self.assertIsNotNone(sg)
        self.assertIsNotNone(end_l)
        expected = (
            initial_l * 1.05 * WATER_DENSITY_AT_20_C * extract_from_sg(1.05) / 100
            + extra_kg
        )
        self.assertAlmostEqual(
            end_l * sg * WATER_DENSITY_AT_20_C * extract_from_sg(sg) / 100,
            expected,
            places=10,
        )

    def test_control_pair_corrects_volume_and_total_extract(self):
        context = self.context(_volume(), _sample())
        self.assertAlmostEqual(context.post_boil_volume.value, 27)
        self.assertEqual(context.post_boil_volume.source, "balance")
        self.assertGreater(context.post_boil_density.value, 1.05)
        self.assert_extract(context, 31)
        self.assertEqual(
            (context.evaporation_l, context.boiling_c, context.chiller),
            (4, 99, "plate"),
        )
        self.assertEqual(context, self.context(_sample(), _volume()))

    def test_partial_inputs(self):
        context = self.context(_volume())
        self.assertAlmostEqual(context.post_boil_volume.value, 27)
        self.assertEqual(
            (context.post_boil_density.value, context.post_boil_density.source),
            (1.060, "plan"),
        )
        self.assertEqual(
            (context.post_boil_ph.value, context.post_boil_ph.source), (5.25, "default")
        )

        context = self.context(_sample())
        self.assert_extract(context, 29)
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.PLAN_PRE_BOIL_VOLUME
        )
        self.assertEqual(context.post_boil_volume.value, 25)

        self.brew["recipe"]["beerjson"]["boil"]["boil_time"] = quantity(90, "min")
        context = self.context(_ph())
        self.assertEqual(
            (context.post_boil_volume.value, context.post_boil_density.value),
            (25, 1.060),
        )
        self.assertAlmostEqual(context.post_boil_ph.value, 5.35)
        self.assertEqual(context.post_boil_ph.source, "sample")

    def test_ph_only_sample_preserves_sg_and_excludes_other_stages(self):
        context = self.context(
            _ph(80, "mashing", "mash"),
            _ph(79, "lautering", "sparge"),
            _ph(72),
            _sample(),
            _volume(),
            _ph(81, "boil", "mid-boil"),
        )
        self.assertEqual((context.ph_id, context.density_id), ("ph", "sg"))
        self.assertAlmostEqual(context.post_boil_ph.value, 5.4)
        self.assert_extract(context, 31)

    def test_latest_attempts_win_even_when_unusable(self):
        context = self.context(_sample(72, "bad", temperature=21), _sample(), _volume())
        self.assertEqual(context.density_id, "bad")
        self.assertIsNone(context.pre_boil_sg)
        self.assertEqual(context.density_issue, DensityUnavailable.TEMPERATURE)
        self.assertEqual(context.post_boil_density.value, 1.060)
        self.assertEqual(
            context.post_boil_density.issue, DensityUnavailable.TEMPERATURE
        )

        context = self.context(_volume(72, 0, "empty"), _volume(), _sample())
        self.assertEqual(context.volume_id, "empty")
        self.assertIsNone(context.pre_boil_volume_l)
        self.assertEqual(context.volume_issue, ContextIssue.INVALID_VOLUME)
        self.assert_extract(context, 29)

    def test_time_composition_and_journal_tie_break(self):
        volume, density = _volume(71), _sample()
        sparge = journal_entry(
            71,
            "lautering",
            "sparge_water_added",
            id="sparge",
            volume=tempered_volume_at(2, 80),
        )
        context = self.context(sparge, density, volume)
        self.assert_extract(context, 31)
        context = self.context(volume, sparge, density)
        self.assertIsNone(context.post_boil_density.value)
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.DIFFERENT_COMPOSITION
        )
        context = self.context(volume, density, sparge)
        self.assertIsNone(context.post_boil_density.value)
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.UNKNOWN_EXTRACT_CHANGE
        )

        context = self.context(
            _volume(72), _volume(69, 28, "old"), _volume(72, 32, "tied")
        )
        self.assertEqual(context.volume_id, "tied")
        self.assertAlmostEqual(context.post_boil_volume.value, 28)
        context = self.context(
            _sample(), plan=replace(_PLAN, pre_boil_volume_comparable=False)
        )
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.DIFFERENT_COMPOSITION
        )

    def test_hot_water_affects_volume_once_and_preserves_extract(self):
        context = self.context(_water(), _volume(), _sample())
        self.assertAlmostEqual(context.post_boil_volume.value, 29)
        self.assert_extract(context, 31)
        context = self.context(
            _volume(),
            _sample(),
            plan=replace(
                _PLAN,
                evaporation_l=4,
                remaining_water=(tempered_volume_at(2, 80),),
            ),
        )
        self.assertAlmostEqual(context.post_boil_volume.value, 29)
        self.assert_extract(context, 31)
        context = self.context(_sample(), _water(70))
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.DIFFERENT_COMPOSITION
        )

    def test_lactose_uses_plan_or_fact_and_never_counts_a_captured_dose(self):
        lactose = _lactose()
        index = self.add_lactose(lactose)
        context = self.context(_volume(), _sample())
        self.assertEqual(context.post_boil_volume.value, 25)
        self.assertEqual(
            context.post_boil_volume.issue, ContextIssue.UNKNOWN_VOLUME_CHANGE
        )
        self.assert_extract(context, 31, 0.8)

        plan = replace(
            _PLAN, evaporation_l=4, actual_extract_volume_l={"lactose": 0.25}
        )
        context = self.context(_volume(), _sample(), _addition(index), plan=plan)
        self.assertAlmostEqual(context.post_boil_volume.value, 27.25)
        self.assert_extract(context, 31, 0.4)

        boil_timing = lactose["timing"]
        lactose["timing"] = {"use": "add_to_mash", "time": quantity(10, "min")}
        context = self.context(
            _addition(index, 69, stage="mashing"), _volume(), _sample()
        )
        self.assertAlmostEqual(context.post_boil_volume.value, 27)
        self.assert_extract(context, 31)
        lactose["timing"] = boil_timing
        context = self.context(_volume(), _addition(index, 70), _sample())
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.DIFFERENT_COMPOSITION
        )

    def test_unknown_yield_unknown_volume_and_unplaced_addition(self):
        lactose = _lactose()
        self.add_lactose(lactose)
        lactose["yield"] = {"fine_coarse_difference": quantity(2, "%")}
        context = self.context(_volume(), _sample())
        self.assertIsNone(context.post_boil_density.value)
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.UNKNOWN_EXTRACT_CHANGE
        )
        context = self.context(
            _volume(), _sample(), plan=replace(_PLAN, post_boil_l=None)
        )
        self.assertIsNone(context.post_boil_volume.value)
        self.assertIsNone(context.post_boil_density.value)

        lactose["yield"] = {"fine_grind": quantity(80, "%")}
        lactose["timing"] = {"use": "add_to_boil", "time": quantity(61, "min")}
        context = self.context(_volume(), _sample())
        self.assertEqual(
            context.post_boil_density.issue, ContextIssue.UNKNOWN_EXTRACT_CHANGE
        )

    def test_boundary_inputs_and_pinned_legacy_process(self):
        context = self.context(_volume(liters=3.9), _sample())
        self.assertIsNone(context.post_boil_volume.value)
        self.assertEqual(context.post_boil_volume.issue, ContextIssue.OUTSIDE_BALANCE)
        context = self.context(_sample(), plan=replace(_PLAN, pre_boil_l=None))
        self.assertEqual(context.post_boil_density.issue, ContextIssue.MISSING_PLAN)
        context = self.context(
            _volume(), _sample(), _volume(75, 35, "end", "boil", "end")
        )
        self.assertAlmostEqual(context.post_boil_volume.value, 27)
        self.brew["process"] = completed_brew_batch()["brew"]["process"]
        legacy = _sample(stage="boil")
        legacy["type"] = "measurement"
        legacy.update(legacy.pop("hydrometer"), metric="density")
        context = self.context(_volume(stage="boil"), legacy)
        self.assert_extract(context, 31)
