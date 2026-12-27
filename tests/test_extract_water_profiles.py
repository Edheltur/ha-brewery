"""Verify the bundled extract profiles against the catalog rules and weighing model."""

import unittest
from copy import deepcopy
from decimal import ROUND_HALF_UP, Decimal

from custom_components.brewery.models.generated.ions import Ions

from custom_components.brewery.documents.schema_loader import DocumentLoader
from custom_components.brewery.domain.calculations.mineralization import (
    POTASSIUM_BICARBONATE,
    Ion,
)
from custom_components.brewery.domain.calculations.salt_optimization import (
    suggest_mineralization,
)
from custom_components.brewery.domain.quantities import Volume
from scripts.catalog_validation import check_catalog_links
from scripts.catalog_validation.schemas import (
    CATALOG_SCHEMAS,
    DATA,
    load_validators,
    read_json,
)

_EQUIVALENTS: dict[Ion, float] = {
    "calcium": 20.039,
    "magnesium": 12.153,
    "sodium": 22.990,
    "chloride": -35.453,
    "sulfate": -48.03,
    "bicarbonate": -61.016,
}
_OTHER_SALTS = (
    "calcium_sulfate_dihydrate",
    "magnesium_sulfate_heptahydrate",
    "sodium_bicarbonate",
    "sodium_chloride",
    POTASSIUM_BICARBONATE,
)
_TARGETS = {
    "extract_e00": (0, 0, 0, 0, 0, 0),
    "extract_e10": (27, 0, 0, 48, 0, 0),
    "extract_e01": (23, 0, 0, 0, 56, 0),
    "extract_e11": (25, 0, 0, 24, 28, 0),
}


def _charge(ions: Ions) -> float:
    return sum(ions[ion] / equivalent for ion, equivalent in _EQUIVALENTS.items())


class ExtractWaterProfilesTest(unittest.TestCase):
    def test_catalog_links_enforce_extract_profile_rules(self) -> None:
        filename = "extract_water_profiles.json"
        catalogs = {name: read_json(DATA / name) for name in CATALOG_SCHEMAS}
        validator = load_validators()["water_profiles.json"]
        self.assertEqual(list(check_catalog_links(catalogs)), [])

        generic_filename = "water_profiles.json"
        generic = deepcopy(catalogs[generic_filename])
        generic["profiles"][0]["ions"]["values"]["potassium"] = 0
        validator.validate(generic)
        self.assertEqual(
            list(check_catalog_links(catalogs | {generic_filename: generic})), []
        )

        style_code = catalogs["bjcp-2021.json"]["categories"][0]["styles"][0]["code"]
        ions_error = "expected six explicit targets in mg/l without potassium"
        profile_error = "expected a functional profile without BJCP styles"
        first_name = catalogs[filename]["profiles"][0]["name"]
        cases = (
            (
                "duplicate name",
                lambda first, second: second.update(name=first["name"]),
                f"profiles[1].name: duplicate name {first_name!r}",
            ),
            (
                "explicit K=0",
                lambda first, _: first["ions"]["values"].update(potassium=0),
                f"profiles[0]: {ions_error}",
            ),
            (
                "missing sixth ion",
                lambda first, _: first["ions"]["values"].pop("bicarbonate"),
                f"profiles[0]: {ions_error}",
            ),
            (
                "existing BJCP style",
                lambda first, _: first["bjcp_styles"].append(style_code),
                f"profiles[0]: {profile_error}",
            ),
            (
                "ppm unit",
                lambda first, _: first["ions"].update(unit="ppm"),
                f"profiles[0]: {ions_error}",
            ),
            (
                "historical profile",
                lambda first, _: first.update(kind="historical"),
                f"profiles[0]: {profile_error}",
            ),
        )
        for name, mutate, diagnostic in cases:
            with self.subTest(case=name):
                extract = deepcopy(catalogs[filename])
                mutate(*extract["profiles"][:2])
                validator.validate(extract)
                self.assertEqual(
                    list(check_catalog_links(catalogs | {filename: extract})),
                    [f"{filename}: {diagnostic}"],
                )

    def test_approved_targets_are_reachable_after_weighing(self) -> None:
        loader = DocumentLoader()
        salts = loader.salts((DATA / "salts.json").read_text())
        profiles = loader.water_profiles(
            (DATA / "extract_water_profiles.json").read_text()
        )["profiles"]
        self.assertEqual(len(profiles), len(_TARGETS))
        self.assertEqual({profile["name"] for profile in profiles}, _TARGETS.keys())
        for profile in profiles:
            targets = profile["ions"]["values"]
            self.assertEqual(
                tuple(targets[ion] for ion in _EQUIVALENTS), _TARGETS[profile["name"]]
            )
            self.assertLess(abs(_charge(targets)), 0.019)
            for form in ("calcium_chloride_dihydrate", "calcium_chloride_anhydrous"):
                for liters in (2, 10, 25):
                    with self.subTest(
                        profile=profile["name"], form=form, liters=liters
                    ):
                        plan = suggest_mineralization(
                            Volume({"value": liters, "unit": "l"}),
                            Volume({"value": 0, "unit": "l"}),
                            targets,
                            (form, *_OTHER_SALTS),
                            salts,
                        )
                        vessel = plan.mash
                        assert vessel is not None
                        self.assertNotIn(POTASSIUM_BICARBONATE, plan.doses_g_l)
                        self.assertNotIn("potassium", vessel.concentrations_mg_l)
                        self.assertLessEqual(
                            max(map(abs, vessel.deviations_mg_l.values())), 1.63851
                        )
                        self.assertLess(
                            abs(_charge(vessel.concentrations_mg_l)), 0.0004
                        )
                        for salt, dose in plan.doses_g_l.items():
                            mass = Decimal(str(dose * liters)).quantize(
                                Decimal("0.01"), rounding=ROUND_HALF_UP
                            )
                            self.assertEqual(vessel.masses_g.get(salt, 0), float(mass))
