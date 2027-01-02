"""Directed checks for reconstructing the factual SMPH basis."""

import json
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from unittest import TestCase

from brew_fixtures import (
    boil_and_cooling_sugar,
    completed_brew_batch,
    journal_entry,
    quantity,
    tempered_volume_at,
)

from custom_components.brewery.documents.actual_smph_context import (
    Issue,
    Source,
    build_actual_smph_context,
)
from custom_components.brewery.documents.factual_ibu import _context
from custom_components.brewery.domain.calculations.hot_wort_profile import CoolingSource
from custom_components.brewery.domain.efsm.pre_boil_context import KettlePlan


def _entry(minute, stage, kind, ident, **fields):
    return journal_entry(minute, stage, kind, id=ident, **fields)


def _volume(minute, stage, liters, *, temperature=20, checkpoint="end"):
    return _entry(
        minute,
        stage,
        "measurement",
        f"{stage}-{minute}",
        metric="volume",
        value=tempered_volume_at(liters, temperature),
        checkpoint=checkpoint,
    )


def _transfer(minute, liters=14, temperature=20):
    return _entry(
        minute,
        "transfer",
        "transfer",
        f"to-fermenter-{minute}",
        volume=tempered_volume_at(liters, temperature),
    )


def _temperature(minute, value, **fields):
    return _entry(
        minute,
        "cooling",
        "measurement",
        f"T-{minute}",
        metric="temperature",
        value=quantity(value, "C"),
        **fields,
    )


def _brew(*entries):
    """Use actual boundaries and a pinned hydrometer profile."""
    brew = completed_brew_batch()["brew"]
    brew["recipe"]["beerjson"]["ingredients"]["hop_additions"] = []
    brew["journal"] = [
        _entry(72, "pre_boil", "transition", "boil-start", to="boil"),
        _entry(132, "boil", "transition", "flameout", to="cooling"),
        _entry(154, "cooling", "transition", "transfer-start", to="transfer"),
        *entries,
    ]
    return brew


class ActualSmphContextTest(TestCase):
    def test_planned_residue_adjusts_only_the_evaporation_fallback(self):
        for entries, expected, source in (
            ((), 25, Source.TRANSFERS_ONLY),
            ((_volume(157, "transfer", 1),), 26, Source.TRANSFERS_AND_RESIDUAL),
            (
                (_volume(157, "transfer", 1), _volume(132, "boil", 27)),
                27,
                Source.KETTLE,
            ),
        ):
            with self.subTest(source=source):
                brew = _brew(_transfer(155, 12), _transfer(156, 13), *entries)
                brew["journal"].sort(
                    key=lambda entry: (
                        entry["occurred_at"],
                        entry["type"] == "transition",
                    )
                )
                beer = brew["recipe"]["beerjson"]
                beer["batch_size"] = quantity(25, "l")
                beer["boil"] = {
                    "pre_boil_size": quantity(31.5, "l"),
                    "boil_time": quantity(60, "min"),
                }
                batch = {
                    "brew": brew,
                    "clarifications": {
                        "expected_kettle_residual_volume": tempered_volume_at(3, 20)
                    },
                }
                context = _context(batch, brew, prepare_profile=False)
                self.assertEqual(context.post_boil_volume.value, expected)
                self.assertEqual(context.post_boil_volume.source, source)
                self.assertEqual(context.evaporation.value, 3.5)
                self.assertEqual(context.evaporation.source, Source.PLAN)
                beer["ingredients"]["fermentable_additions"].append(
                    {
                        "name": "Lactose",
                        "type": "sugar",
                        "amount": quantity(1, "kg"),
                        "yield": {"fine_grind": quantity(80, "%")},
                        "timing": {"use": "add_to_boil", "time": quantity(10, "min")},
                    }
                )
                late_extract = _context(batch, brew, prepare_profile=False)
                self.assertEqual(
                    late_extract.post_boil_volume, context.post_boil_volume
                )
                self.assertIsNone(late_extract.evaporation.value)

    def test_factual_evaporation_prefers_observations_over_hot_plan_fallback(self):
        end = _volume(131, "boil", 29.37)
        brew = _brew(end)
        recipe = brew["recipe"]["beerjson"]
        recipe["batch_size"] = quantity(30, "l")
        recipe["boil"] = {
            "pre_boil_size": quantity(33, "l"),
            "boil_time": quantity(60, "min"),
        }
        ingredients = recipe["ingredients"]["fermentable_additions"]
        ingredients.extend(boil_and_cooling_sugar())
        boil = _entry(
            122,
            "boil",
            "ingredient_added",
            "boil-dose",
            ingredient_kind="fermentable",
            recipe_addition_index=len(ingredients) - 2,
            amount=quantity(1, "kg"),
        )
        cooling = _entry(
            132,
            "cooling",
            "ingredient_added",
            "cooling-dose",
            ingredient_kind="fermentable",
            recipe_addition_index=len(ingredients) - 1,
            amount=quantity(1, "kg"),
        )
        brew["journal"].extend((boil, cooling))
        batch = {"brew": brew, "clarifications": {"chiller_type": "immersion"}}
        fallback = _context(batch, brew)
        self.assertEqual(fallback.evaporation.source, Source.PLAN)
        self.assertAlmostEqual(fallback.evaporation.value, 4.26)
        self.assertAlmostEqual(fallback.post_boil_volume.value, 29.37)
        assert fallback.profile is not None
        boil_span, first_cooling_span, *_ = fallback.profile.spans
        self.assertAlmostEqual(boil_span.volume_l(60), 29.37)
        self.assertAlmostEqual(first_cooling_span.volume_l(60), 30)
        self.assertEqual(fallback.volume_changes_l, (0.63,))

        brew["journal"].append(_volume(72, "boil", 34, checkpoint="start"))
        actual = _context(batch, brew)
        self.assertEqual(actual.evaporation.source, Source.BALANCE)
        self.assertAlmostEqual(actual.evaporation.value, 5.26)

        brew["journal"].remove(cooling)
        unknown_cooling = _context(batch, brew)
        self.assertEqual(unknown_cooling.evaporation, actual.evaporation)
        self.assertIsNone(unknown_cooling.profile)
        self.assertEqual(
            unknown_cooling.profile_issue, Issue.UNSUPPORTED_VOLUME_HISTORY
        )

        brew["journal"].remove(boil)
        unknown_boil = _context(batch, brew)
        self.assertIsNone(unknown_boil.evaporation.value)
        self.assertEqual(unknown_boil.post_boil_volume, actual.post_boil_volume)
        self.assertIsNone(unknown_boil.profile)

    def test_strict_volume_priority_and_sources(self):
        for residual, expected, source in (
            (1.5, 29.5, Source.TRANSFERS_AND_RESIDUAL),
            (0, 28, Source.TRANSFERS_AND_RESIDUAL),
            (None, 28, Source.TRANSFERS_ONLY),
        ):
            with self.subTest(residual=residual):
                brew = _brew(_transfer(155), _transfer(156))
                if residual is not None:
                    brew["journal"].append(_volume(157, "transfer", residual))
                result = build_actual_smph_context(brew, KettlePlan(post_boil_l=25))
                self.assertAlmostEqual(result.post_boil_volume.value, expected)
                self.assertEqual(result.post_boil_volume.source, source)
                self.assertEqual(
                    result.post_boil_volume.issue,
                    Issue.MISSING_RESIDUAL if residual is None else None,
                )
                brew["journal"].append(_volume(131, "boil", 30, temperature=100))
                direct = build_actual_smph_context(brew, KettlePlan())
                self.assertAlmostEqual(direct.post_boil_volume.value, 30)
                self.assertEqual(direct.post_boil_volume.source, Source.KETTLE)

    def test_stale_residual_or_end_reading_and_independent_normalization(self):
        water = _entry(
            131, "boil", "top_up_water_added", "water", volume=tempered_volume_at(2, 80)
        )
        brew = _brew(
            _volume(131, "boil", 30),
            water,
            _transfer(155, temperature=75),
            _volume(156, "transfer", 1.5, temperature=38),
            _transfer(157, temperature=40),
        )
        result = build_actual_smph_context(brew, KettlePlan(post_boil_l=25))
        self.assertAlmostEqual(result.post_boil_volume.value, 28)
        self.assertEqual(result.post_boil_volume.issue, Issue.MISSING_RESIDUAL)

        direct = _volume(131, "boil", 30)
        water["volume"] = tempered_volume_at(1, 20)
        loss = _entry(145, "cooling", "note", "lost", text="sample")
        transfers = (_transfer(155), _transfer(156), _volume(157, "transfer", 1.5))
        kettle = KettlePlan(post_boil_l=25)
        current = build_actual_smph_context(_brew(water, direct, *transfers), kettle)
        stale = build_actual_smph_context(_brew(direct, water, *transfers), kettle)
        unavailable = build_actual_smph_context(
            _brew(direct, water, loss, *transfers), kettle, losses_l={"lost": 0.1}
        )
        self.assertAlmostEqual(current.post_boil_volume.value, 30)
        self.assertAlmostEqual(stale.post_boil_volume.value, 29.5)
        self.assertIsNone(unavailable.post_boil_volume.value)
        self.assertEqual(unavailable.post_boil_volume.issue, Issue.CHANGED_WORT)

    def test_partial_transfer_and_changed_post_boil_make_sum_unusable(self):
        first = _transfer(155)
        second = _transfer(156)
        del second["volume"]
        result = build_actual_smph_context(
            _brew(first, second), KettlePlan(post_boil_l=25)
        )
        self.assertIsNone(result.post_boil_volume.value)
        self.assertEqual(result.post_boil_volume.issue, Issue.INCOMPLETE_TRANSFER)
        sample = _entry(145, "cooling", "note", "sample-loss", text="sample")
        brew = _brew(first, _transfer(156), sample)
        loss = build_actual_smph_context(
            brew, KettlePlan(), losses_l={"sample-loss": None}
        )
        self.assertEqual(loss.post_boil_volume.issue, Issue.CHANGED_WORT)
        brew["journal"].append(
            _entry(
                146,
                "cooling",
                "top_up_water_added",
                "water",
                volume=tempered_volume_at(1, 25),
            )
        )
        self.assertEqual(
            build_actual_smph_context(brew, KettlePlan()).post_boil_volume.issue,
            Issue.CHANGED_WORT,
        )

    def test_sg_ph_and_evaporation_use_actual_order(self):
        end_sg = _entry(
            130,
            "boil",
            "sample",
            "end-sg",
            checkpoint="end",
            hydrometer={
                "instrument": "hydrometer_sg_20c",
                "value": quantity(1.054, "sg"),
                "temperature": quantity(20, "C"),
            },
        )
        end_og = deepcopy(end_sg)
        end_og.update(_entry(157, "transfer", "sample", "og", checkpoint="end"))
        end_og["hydrometer"]["value"]["value"] = 1.05
        pre_ph = _entry(
            71, "pre_boil", "sample", "pre-ph", ph={"value": quantity(5.5, "pH")}
        )
        brew = _brew(
            _volume(72, "boil", 32, checkpoint="start"),
            pre_ph,
            end_sg,
            _volume(131, "boil", 30),
            _transfer(155),
            end_og,
        )
        context = build_actual_smph_context(brew, KettlePlan(chiller="plate"))
        self.assertEqual(context.gravity.source, Source.TRANSFER_GRAVITY)
        self.assertAlmostEqual(context.gravity.value, 1.05)
        self.assertAlmostEqual(context.ph.value, 5.4)
        self.assertEqual(context.ph.source, Source.PRE_BOIL_PH)
        self.assertAlmostEqual(context.evaporation.value, 2)
        self.assertIsNotNone(context.profile)
        brew["journal"].append(
            _entry(
                130,
                "boil",
                "top_up_water_added",
                "water",
                volume=tempered_volume_at(2, 80),
            )
        )
        context = build_actual_smph_context(brew, KettlePlan(chiller="plate"))
        self.assertAlmostEqual(context.evaporation.value, 4)
        self.assertEqual(context.evaporation.source, Source.BALANCE)
        self.assertEqual(context.profile_issue, Issue.UNSUPPORTED_VOLUME_HISTORY)
        brew["journal"].remove(end_og)
        self.assertIsNone(build_actual_smph_context(brew, KettlePlan()).gravity.value)

    def test_late_extract_without_volume_does_not_turn_into_evaporation(self):
        brew = _brew(
            _volume(72, "boil", 32, checkpoint="start"), _volume(131, "boil", 30)
        )
        ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        ingredients.append(
            {
                "name": "Dry malt extract",
                "type": "extract",
                "amount": quantity(1, "kg"),
                "yield": {"fine_grind": quantity(80, "%")},
            }
        )
        brew["journal"].append(
            _entry(
                125,
                "boil",
                "ingredient_added",
                "extract",
                ingredient_kind="fermentable",
                recipe_addition_index=len(ingredients) - 1,
                amount=quantity(1, "kg"),
            )
        )
        unknown = build_actual_smph_context(brew, KettlePlan())
        self.assertIsNone(unknown.evaporation.value)
        fallback = build_actual_smph_context(brew, KettlePlan(evaporation_l=3))
        self.assertEqual(fallback.evaporation.issue, Issue.PLANNED_EVAPORATION)
        known = build_actual_smph_context(
            brew, KettlePlan(actual_extract_volume_l={"extract": 0.25})
        )
        self.assertAlmostEqual(known.evaporation.value, 2.25)

    def test_sugar_uses_confirmed_mass_and_only_adjusts_volume_after_the_checkpoint(
        self,
    ):
        for minute, pre_volume, evaporation in ((71, 32.63, 2.63), (125, 32, 2.63)):
            with self.subTest(minute=minute):
                brew = _brew(
                    _volume(72, "boil", pre_volume, checkpoint="start"),
                    _volume(131, "boil", 30),
                    _entry(
                        131,
                        "boil",
                        "sample",
                        "end-sg",
                        checkpoint="end",
                        hydrometer={
                            "instrument": "hydrometer_sg_20c",
                            "value": quantity(1.070, "sg"),
                            "temperature": quantity(20, "C"),
                        },
                    ),
                )
                ingredients = brew["recipe"]["beerjson"]["ingredients"][
                    "fermentable_additions"
                ]
                ingredients.append(
                    {
                        "name": "Lactose",
                        "type": "sugar",
                        "amount": quantity(2, "kg"),
                        "yield": {"fine_grind": quantity(80, "%")},
                        "timing": {"use": "add_to_boil", "time": quantity(7, "min")},
                    }
                )
                dose = _entry(
                    minute,
                    "pre_boil" if minute < 72 else "boil",
                    "ingredient_added",
                    "lactose",
                    ingredient_kind="fermentable",
                    recipe_addition_index=len(ingredients) - 1,
                    amount=quantity(1000, "g"),
                )
                brew["journal"].append(dose)
                context = build_actual_smph_context(
                    brew, KettlePlan(chiller="immersion")
                )
                self.assertIsNotNone(context.profile)
                self.assertAlmostEqual(context.post_boil_volume.value, 30)
                self.assertAlmostEqual(context.evaporation.value, evaporation)
                self.assertAlmostEqual(context.gravity.value, 1.070)
                self.assertAlmostEqual(context.malt_sg, 1.059818, places=6)
                ingredients[-1]["yield"] = {}
                unknown = build_actual_smph_context(
                    brew, KettlePlan(chiller="immersion")
                )
                self.assertIsNone(unknown.profile)
                self.assertEqual(
                    unknown.profile_issue, Issue.UNSUPPORTED_VOLUME_HISTORY
                )
                ingredients[-1]["yield"] = {"fine_grind": quantity(80, "%")}
                dose["amount"] = quantity(0, "g")
                canceled = build_actual_smph_context(
                    brew, KettlePlan(chiller="immersion")
                )
                self.assertEqual(canceled.malt_sg, canceled.gravity.value)
                brew["journal"].remove(dose)
                missing = build_actual_smph_context(
                    brew, KettlePlan(chiller="immersion", evaporation_l=3)
                )
                self.assertIsNone(missing.profile)
                self.assertEqual(
                    missing.profile_issue, Issue.UNSUPPORTED_VOLUME_HISTORY
                )

    def test_report_retains_only_the_sugar_in_collected_wort(self):
        def extract(volume, sg):
            plato = 135.997 * sg**3 - 630.272 * sg**2 + 1111.14 * sg - 616.868
            return volume * 0.998203 * sg * plato / 100

        brew = _brew(
            _volume(72, "boil", 30, checkpoint="start"),
            _volume(131, "boil", 30),
            _entry(
                131,
                "boil",
                "sample",
                "end-sg",
                checkpoint="end",
                hydrometer={
                    "instrument": "hydrometer_sg_20c",
                    "value": quantity(1.070, "sg"),
                    "temperature": quantity(20, "C"),
                },
            ),
        )
        ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        ingredients.append(
            {
                "name": "Lactose",
                "type": "sugar",
                "amount": quantity(1, "kg"),
                "yield": {"fine_grind": quantity(100, "%")},
                "timing": {"use": "add_to_mash"},
            }
        )
        dose = _entry(
            67,
            "pre_boil",
            "ingredient_added",
            "lactose",
            ingredient_kind="fermentable",
            recipe_addition_index=len(ingredients) - 1,
            amount=quantity(1, "kg"),
        )
        loss = _entry(
            68, "pre_boil", "transfer", "withdrawal", volume=tempered_volume_at(3, 20)
        )
        top_up = _entry(
            69,
            "pre_boil",
            "top_up_water_added",
            "replacement",
            volume=tempered_volume_at(3, 20),
        )
        brew["journal"].extend((dose, loss, top_up))
        batch = {"brew": brew, "clarifications": {"chiller_type": "immersion"}}
        actual = _context(batch, brew)
        self.assertIsNotNone(actual.profile)
        self.assertEqual(actual.evaporation.value, 0)
        self.assertAlmostEqual(actual.gravity.value, 1.070)
        self.assertAlmostEqual(
            extract(30, 1.070) - extract(30, actual.malt_sg), 0.9, places=4
        )

        del loss["volume"]
        unknown = _context(batch, brew)
        self.assertIsNone(unknown.profile)
        self.assertIsNone(unknown.malt_sg)
        self.assertEqual(unknown.gravity.value, actual.gravity.value)
        loss["volume"] = tempered_volume_at(3, 20)
        dose["stage"] = "mashing"
        runoff_unknown = _context(batch, brew)
        self.assertIsNone(runoff_unknown.profile)
        self.assertIsNone(runoff_unknown.malt_sg)

    def test_zero_planned_sugar_needs_no_factual_confirmation(self):
        brew = _brew(
            _volume(72, "lautering", 32, checkpoint="start"),
            _volume(131, "boil", 30),
            _entry(
                131,
                "boil",
                "sample",
                "end-sg",
                checkpoint="end",
                hydrometer={
                    "instrument": "hydrometer_sg_20c",
                    "value": quantity(1.070, "sg"),
                    "temperature": quantity(20, "C"),
                },
            ),
        )
        brew["process"] = json.loads(
            (
                Path(__file__).parents[1]
                / "custom_components/brewery/data/processes/brewing/all_grain.json"
            ).read_text()
        )
        ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        kettle = KettlePlan(chiller="immersion")
        baseline = build_actual_smph_context(brew, kettle)
        self.assertTrue(baseline.complete)
        for stage, timing in (
            ("mashing", {"use": "add_to_mash"}),
            (
                "cooling",
                {
                    "use": "add_to_boil",
                    "time": quantity(0, "min"),
                    "duration": quantity(3, "min"),
                },
            ),
        ):
            with self.subTest(stage=stage):
                sugar = {
                    "name": "Lactose",
                    "type": "sugar",
                    "amount": quantity(0, "g"),
                    "yield": {"fine_grind": quantity(100, "%")},
                    "timing": timing,
                }
                ingredients.append(sugar)
                actual = build_actual_smph_context(brew, kettle)
                assert actual.profile is not None
                self.assertEqual(actual.profile.inputs, baseline.profile.inputs)
                self.assertEqual(
                    replace(actual, profile=None), replace(baseline, profile=None)
                )
                sugar["amount"] = quantity(1, "kg")
                self.assertIsNone(build_actual_smph_context(brew, kettle).profile)
                brew["journal"].append(
                    _entry(
                        60 if stage == "mashing" else 135,
                        stage,
                        "ingredient_added",
                        "canceled",
                        ingredient_kind="fermentable",
                        recipe_addition_index=len(ingredients) - 1,
                        amount=quantity(0, "g"),
                    )
                )
                actual = build_actual_smph_context(brew, kettle)
                assert actual.profile is not None
                self.assertEqual(actual.profile.inputs, baseline.profile.inputs)
                self.assertEqual(
                    replace(actual, profile=None), replace(baseline, profile=None)
                )
                brew["journal"].pop()
                ingredients.pop()

    def test_cooling_delegates_interpolation_and_stops_at_gap_or_crossing(self):
        brew = _brew(
            _volume(131, "boil", 30),
            _temperature(132, 92, automatic=True),
            _volume(135, "cooling", 30, temperature=85, checkpoint="start"),
            _temperature(140, 65),
            _temperature(145, 45),
        )
        original = deepcopy(brew)
        none = KettlePlan(chiller="none", boiling_c=98, evaporation_l=0)
        context = build_actual_smph_context(brew, none)
        self.assertEqual(brew, original)
        self.assertEqual(
            [point.celsius for point in context.cooling_samples], [85, 65, 45]
        )
        self.assertEqual(context.profile.cooling_source, CoolingSource.MEASURED)
        self.assertEqual(context.profile.spans[0].temperature.celsius(1), 98)
        self.assertGreater(context.profile.boundaries[-1], 68)
        self.assertLess(context.profile.boundaries[-1], 73)
        brew["journal"].append(_temperature(140, 64))
        self.assertIsNone(build_actual_smph_context(brew, none).profile)
        immersion = build_actual_smph_context(
            brew, KettlePlan(chiller="immersion", evaporation_l=0)
        )
        self.assertEqual(
            immersion.profile.cooling_source, CoolingSource.MEASURED_AND_MODEL
        )
        plate = build_actual_smph_context(
            brew, KettlePlan(chiller="plate", evaporation_l=0)
        )
        self.assertEqual(plate.profile.cooling_source, CoolingSource.MODEL)

    def test_hop_facts_require_compatible_pin_and_keep_explicit_zero(self):
        brew = _brew(_volume(131, "boil", 30))
        brew["recipe"]["beerjson"]["ingredients"]["hop_additions"] = [
            {
                "name": "Saaz",
                "timing": {"use": "add_to_boil"},
                "amount": quantity(20, "g"),
            }
            for _ in range(3)
        ]
        dose = _entry(
            90,
            "boil",
            "ingredient_added",
            "dose",
            ingredient_kind="hop",
            recipe_addition_index=0,
            amount=quantity(32, "g"),
        )
        brew["journal"].extend(
            [
                dose,
                _entry(
                    95,
                    "boil",
                    "ingredient_added",
                    "zero",
                    ingredient_kind="hop",
                    recipe_addition_index=1,
                    amount=quantity(0, "g"),
                ),
            ]
        )
        pinned = {
            "additions": [{"recipe_addition_index": 0, "package_id": "saaz"}],
            "packages": {
                "saaz": {
                    "evaluated_on": "2026-01-20",
                    "passport": {"facts": {"name": "Saaz", "declared_aa_pct": 6}},
                    "aging": {
                        "factor": 0.75,
                        "ba": {"base": 0.04},
                        "loss": {"base": 0.3},
                    },
                }
            },
        }
        no_pin = build_actual_smph_context(brew, KettlePlan())
        self.assertEqual(no_pin.hops[0].issue, Issue.HOP_PACKAGE)
        self.assertEqual(no_pin.hops[0].grams, 32)
        self.assertEqual(no_pin.hops[1].grams, 0)
        self.assertIsNone(no_pin.hops[1].issue)
        self.assertEqual(no_pin.hops[2].issue, Issue.HOP_FACT)
        context = build_actual_smph_context(brew, KettlePlan(), pinned_plan=pinned)
        self.assertEqual(context.hops[0].evaluated_on, "2026-01-20")
        self.assertEqual(context.hops[0].minute, 18)
        (portion,) = context.modeled_portions
        self.assertEqual(
            (
                portion.grams,
                portion.alpha,
                portion.beta,
                portion.retention,
                portion.reference_loss,
            ),
            (32, 0.06, 0.04, 0.75, 0.3),
        )
        self.assertFalse(context.complete)
        dose["actual_hop"] = {"variety": "Other", "declared_aa_pct": 6}
        changed = build_actual_smph_context(brew, KettlePlan(), pinned_plan=pinned)
        self.assertEqual(changed.hops[0].issue, Issue.HOP_PACKAGE)

    def test_unconfirmed_late_extract_qualifies_evaporation_only(self):
        brew = _brew(
            _volume(72, "boil", 32, checkpoint="start"),
            _volume(131, "boil", 30),
            _entry(
                131,
                "boil",
                "sample",
                "end-sg",
                checkpoint="end",
                hydrometer={
                    "instrument": "hydrometer_sg_20c",
                    "value": quantity(1.054, "sg"),
                    "temperature": quantity(20, "C"),
                },
            ),
        )
        ingredients = brew["recipe"]["beerjson"]["ingredients"]["fermentable_additions"]
        ingredients.extend(
            {
                "name": name,
                "type": "sugar",
                "amount": quantity(1, "kg"),
                "timing": timing,
                "yield": {"fine_grind": quantity(80, "%")},
            }
            for name, timing in (
                ("Lactose", {"use": "add_to_boil", "time": quantity(10, "min")}),
                (
                    "Cooling sugar",
                    {
                        "use": "add_to_boil",
                        "time": quantity(0, "min"),
                        "duration": quantity(3, "min"),
                    },
                ),
            )
        )
        unknown = build_actual_smph_context(brew, KettlePlan(chiller="plate"))
        fallback = build_actual_smph_context(
            brew, KettlePlan(chiller="plate", evaporation_l=3)
        )
        self.assertAlmostEqual(unknown.post_boil_volume.value, 30)
        self.assertAlmostEqual(unknown.gravity.value, 1.054)
        self.assertEqual(fallback.post_boil_volume, unknown.post_boil_volume)
        self.assertEqual(fallback.gravity, unknown.gravity)
        self.assertIsNone(unknown.evaporation.value)
        self.assertIsNone(unknown.profile)
        self.assertEqual(fallback.evaporation.value, 3)
        self.assertEqual(fallback.evaporation.issue, Issue.PLANNED_EVAPORATION)

        confirmation = _entry(
            122,
            "boil",
            "ingredient_added",
            "dose",
            ingredient_kind="fermentable",
            recipe_addition_index=len(ingredients) - 2,
            amount=quantity(0, "g"),
        )
        brew["journal"].append(confirmation)
        zero = build_actual_smph_context(brew, KettlePlan(chiller="plate"))
        self.assertEqual(zero.evaporation.source, Source.BALANCE)
        self.assertAlmostEqual(zero.evaporation.value, 2)
        self.assertIsNone(zero.profile)
        self.assertEqual(zero.profile_issue, Issue.UNSUPPORTED_VOLUME_HISTORY)
        brew["journal"].append(
            _entry(
                133,
                "cooling",
                "ingredient_added",
                "cooling-canceled",
                ingredient_kind="fermentable",
                recipe_addition_index=len(ingredients) - 1,
                amount=quantity(0, "g"),
            )
        )
        self.assertIsNotNone(
            build_actual_smph_context(brew, KettlePlan(chiller="plate")).profile
        )
        del brew["journal"][-1]
        confirmation["recipe_addition_index"] += 1
        wrong_position = build_actual_smph_context(brew, KettlePlan(chiller="plate"))
        self.assertIsNone(wrong_position.evaporation.value)

    def test_legacy_same_time_start_survives_later_start_reading(self):
        brew = _brew(
            _volume(72, "boil", 32, checkpoint="start"),
            _volume(73, "boil", 34, checkpoint="start"),
            _volume(131, "boil", 30),
        )
        context = build_actual_smph_context(brew, KettlePlan(chiller="plate"))
        self.assertEqual(context.evaporation.source, Source.BALANCE)
        self.assertAlmostEqual(context.evaporation.value, 2)
        self.assertIn("boil-72", context.evaporation.fact_ids)
        self.assertIsNotNone(context.profile)

    def test_manual_boil_temperature_at_flameout_anchors_cooling(self):
        brew = _brew(
            _volume(131, "boil", 30),
            _temperature(132, 100, automatic=True),
            _temperature(142, 45),
        )
        manual = _entry(
            132,
            "boil",
            "measurement",
            "flameout-temp",
            metric="temperature",
            value=quantity(94, "C"),
        )
        brew["journal"].insert(1, manual)
        kettle = KettlePlan(chiller="none", evaporation_l=0)
        observed = build_actual_smph_context(brew, kettle)
        self.assertEqual(
            [point.celsius for point in observed.cooling_samples], [94, 45]
        )
        self.assertEqual(observed.profile.spans[0].temperature.celsius(1), 100)
        self.assertEqual(observed.profile.spans[1].temperature.celsius(60), 94)
        self.assertAlmostEqual(observed.profile.spans[1].temperature.celsius(65), 69.5)

        duplicate = _temperature(132, 93)
        brew["journal"].append(duplicate)
        ambiguous = build_actual_smph_context(brew, kettle)
        self.assertIsNone(ambiguous.profile)
        brew["journal"].remove(duplicate)
        brew["journal"].remove(manual)
        modeled = build_actual_smph_context(brew, kettle)
        self.assertEqual([point.celsius for point in modeled.cooling_samples], [45])
        self.assertEqual(modeled.profile.spans[1].temperature.celsius(60), 100)

    def test_cooling_hop_retains_fact_time_without_modeled_contribution(self):
        brew = _brew(
            _volume(131, "boil", 30),
            _entry(
                131,
                "boil",
                "sample",
                "end-sg",
                checkpoint="end",
                hydrometer={
                    "instrument": "hydrometer_sg_20c",
                    "value": quantity(1.054, "sg"),
                    "temperature": quantity(20, "C"),
                },
            ),
            _entry(
                135,
                "cooling",
                "ingredient_added",
                "steep",
                ingredient_kind="hop",
                recipe_addition_index=0,
                amount=quantity(12, "g"),
            ),
        )
        brew["recipe"]["beerjson"]["ingredients"]["hop_additions"] = [
            {
                "name": "Saaz",
                "timing": {
                    "use": "add_to_boil",
                    "time": quantity(0, "min"),
                    "duration": quantity(10, "min"),
                },
                "amount": quantity(12, "g"),
            }
        ]
        context = build_actual_smph_context(
            brew, KettlePlan(chiller="plate", evaporation_l=0)
        )
        (hop,) = context.hops
        self.assertEqual(
            (hop.fact_id, hop.grams, hop.minute, hop.issue),
            ("steep", 12, 63, Issue.HOP_USE),
        )
        self.assertIsNotNone(context.profile)
        self.assertIsNotNone(context.gravity.value)
        self.assertNotIn(63, context.profile.inputs.event_minutes)
        self.assertEqual(context.modeled_portions, ())
        self.assertFalse(context.complete)
