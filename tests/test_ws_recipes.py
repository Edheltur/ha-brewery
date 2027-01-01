import json
from unittest.mock import patch

from ws_support import WebSocketTestCase

from custom_components import brewery
from custom_components.brewery.adapters.websocket import STORAGE, _diagnostic_salts
from custom_components.brewery.documents.catalog_projection import (
    recipe_summary,
)
from custom_components.brewery.domain.storage.sqlite import (
    DocumentStore,
    StoredDocument,
)
from scripts.catalog_validation.schemas import SCHEMAS


class RecipeWebSocketTest(WebSocketTestCase):
    async def test_preview_import_and_read_after_restart(self) -> None:
        selected = {
            **self.original,
            "batch_size": {"value": 4.5, "unit": "gal"},
        }
        document = self._document(self.original, selected)
        preview = await self._command("preview", document=document)
        self.assertEqual(
            preview["result"],
            [
                {"position": 0, "name": self.original["name"]},
                {"position": 1, "name": self.original["name"]},
            ],
        )
        self.assertEqual((await self._command("list"))["result"], [])
        imported = (await self._command("import", document=document, position=1))[
            "result"
        ]
        self.assertEqual(imported["recipe"]["beerjson"], selected)
        self.assertEqual(imported["revision"], 1)

        self.assertTrue(await brewery.async_unload_entry(self.hass, self.entry))
        self.assertEqual(
            (await self._command("list"))["error"]["code"], "catalog_unavailable"
        )
        await self.hass.async_stop(force=True)
        await self._start()

        self.client = self._connect(admin=False)
        self.assertEqual(
            (await self._command("list"))["result"], [self._recipe_entry(imported)]
        )
        read = await self._command("get", recipe_id=imported["recipe"]["id"])
        self.assertEqual(read["result"]["recipe"], imported["recipe"])
        self.assertEqual(read["result"]["revision"], imported["revision"])
        self.assertNotIn("bjcp_style", read["result"])
        water = read["result"]["water"]
        self.assertEqual(water["targets"], {})
        self.assertEqual(water["author"], [])
        self.assertTrue(water["catalog"])
        self.assertTrue(
            all("matches_style" not in profile for profile in water["catalog"])
        )
        missing = await self._command("get", recipe_id="missing")
        self.assertEqual(missing["error"]["code"], "recipe_not_found")

    async def test_recipe_details_include_bundled_style_ranges(self) -> None:
        recipe = {
            **self.original,
            "style": {
                "name": "American Light Lager",
                "category": "Standard American Beer",
                "category_number": 1,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
            "color_estimate": {"value": 10, "unit": "EBC"},
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        self.assertNotIn("style_ranges", imported)
        read = await self._command("get", recipe_id=imported["recipe"]["id"])
        self.assertEqual(read["result"]["recipe"], imported["recipe"])
        self.assertIn(
            {
                "metric": "color",
                "code": "1A",
                "min": 3.94,
                "max": 5.91,
                "outside": True,
            },
            read["result"]["style_ranges"],
        )

        (bjcp,) = [
            group for group in read["result"]["diagnostics"] if group["code"] == "bjcp"
        ]
        self.assertIn(
            {"metric": "color", "min": 3.94, "max": 5.91, "value": 10, "unit": "EBC"},
            bjcp["ranges"],
        )

    async def test_recipe_diagnostics_belong_to_read_revision(self) -> None:
        recipe = {
            **self.original,
            "mash": {
                "name": "Infusion and zero sparge",
                "grain_temperature": {"value": 20, "unit": "C"},
                "mash_steps": [
                    {
                        "name": name,
                        "type": kind,
                        "amount": {"value": value, "unit": "l"},
                        "step_temperature": {"value": 67, "unit": "C"},
                        "step_time": {"value": 60, "unit": "min"},
                    }
                    for name, kind, value in [
                        ("Mash", "infusion", 20),
                        ("Sparge", "sparge", 0),
                    ]
                ],
            },
            "boil": {"boil_time": {"value": 60, "unit": "min"}},
            "original_gravity": {"value": 1.048, "unit": "sg"},
        }
        original_grain = self.original["ingredients"]["fermentable_additions"][0]
        incompatible = {
            **recipe,
            "type": "partial mash",
            "mash": {
                **recipe["mash"],
                "mash_steps": [
                    {**recipe["mash"]["mash_steps"][0], "type": "decoction"}
                ],
            },
            "ingredients": {
                **recipe["ingredients"],
                "fermentable_additions": [
                    {**original_grain, "amount": {"value": 5, "unit": "kg"}},
                    {
                        **original_grain,
                        "name": "Other grain",
                        "amount": {"value": 1, "unit": "l"},
                    },
                ],
            },
        }
        imported = await self._command(
            "import", document=self._document(incompatible), position=0
        )
        self.assertTrue(imported["success"], imported)
        write = imported["result"]
        self.assertNotIn("diagnostics", write)
        self.assertNotIn("normalized_ingredients", write)
        recipe_id = write["recipe"]["id"]
        result = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(result["revision"], write["revision"])
        diagnostics = {group["code"]: group for group in result["diagnostics"]}
        self.assertEqual(
            set(diagnostics), {"unsupported_mash", "grain_volume", "recipe_type"}
        )
        self.assertEqual(diagnostics["unsupported_mash"]["actions"], ["plan"])
        self.assertEqual(
            diagnostics["grain_volume"]["positions"],
            [
                {
                    "array": "fermentable_additions",
                    "index": 1,
                    "name": "Other grain",
                    "amount": {"value": 1, "unit": "l"},
                }
            ],
        )
        # The dose limitation is known, but an unsupported recipe has no resolved graph.
        self.assertEqual(diagnostics["grain_volume"]["extract_points"], [])
        self.assertTrue(diagnostics["grain_volume"]["grain_shares_unavailable"])
        recipe["ingredients"] = {
            **recipe["ingredients"],
            "fermentable_additions": [
                original_grain,
                {
                    **original_grain,
                    "name": "Zero grain",
                    "amount": {"value": 0, "unit": "l"},
                },
            ],
        }
        reimported = await self._command(
            "reimport",
            recipe_id=recipe_id,
            expected_revision=write["revision"],
            document=self._document(recipe),
            position=0,
        )
        self.assertTrue(reimported["success"], reimported)
        self.assertNotIn("diagnostics", reimported["result"])
        current = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(current["revision"], reimported["result"]["revision"])
        self.assertEqual(current["recipe"]["beerjson"], recipe)
        self.assertEqual(
            [group["code"] for group in current["diagnostics"]], ["grain_total"]
        )
        self.assertFalse(
            any(dose["unit"] == "%" for dose in current["normalized_ingredients"])
        )

        invalid_targets = {
            **recipe,
            "efficiency": {"brewhouse": {"value": -1, "unit": "%"}},
            "batch_size": {"value": -1, "unit": "l"},
        }
        changed = await self._command(
            "reimport",
            recipe_id=recipe_id,
            expected_revision=current["revision"],
            document=self._document(invalid_targets),
            position=0,
        )
        self.assertTrue(changed["success"], changed)
        diagnostics = (await self._command("get", recipe_id=recipe_id))["result"][
            "diagnostics"
        ]
        self.assertEqual(
            {group["code"] for group in diagnostics},
            {"efficiency", "batch_size", "grain_total"},
        )

    async def test_recipe_diagnostics_distinguish_operations_timing_and_report_scope(
        self,
    ) -> None:
        timing = {"use": "add_to_boil", "time": {"value": 10, "unit": "min"}}
        grain = self.original["ingredients"]["fermentable_additions"][0]
        recipe = {
            **self.original,
            "ingredients": {
                **self.original["ingredients"],
                "fermentable_additions": [
                    {
                        "name": "Lactose",
                        "type": "sugar",
                        "color": {"value": 0, "unit": "EBC"},
                        "amount": {"value": 700, "unit": "g"},
                        "yield": {"fine_coarse_difference": {"value": 2, "unit": "%"}},
                        "timing": timing,
                    },
                    {
                        **self.original["ingredients"]["fermentable_additions"][0],
                        "amount": {"value": -1, "unit": "kg"},
                    },
                    {
                        **grain,
                        "name": "Late grain",
                        "amount": {"value": 1, "unit": "l"},
                        "timing": timing,
                    },
                    {
                        **grain,
                        "name": "Untimed grain",
                        "amount": {"value": 1, "unit": "l"},
                        "timing": {"use": "add_to_mash"},
                    },
                    {
                        "name": "Liquid extract",
                        "type": "extract",
                        "color": {"value": 0, "unit": "EBC"},
                        "amount": {"value": 1, "unit": "l"},
                        "yield": {"fine_grind": {"value": 75, "unit": "%"}},
                        "timing": timing,
                    },
                ],
                "hop_additions": [
                    {
                        "name": "Cascade",
                        "alpha_acid": {"value": 6, "unit": "%"},
                        "amount": {"value": 10, "unit": "g"},
                        "timing": step_timing,
                    }
                    for step_timing in (
                        timing,
                        {**timing, "specific_gravity": {"value": 1.05, "unit": "sg"}},
                        {**timing, "use": "add_to_fermentation"},
                    )
                ],
                "miscellaneous_additions": [
                    {
                        "name": "Cocoa",
                        "type": "flavor",
                        "amount": {"value": 30, "unit": "g"},
                        "timing": timing,
                    },
                ],
            },
            "batch_size": {"value": 0, "unit": "l"},
        }
        imported = await self._command(
            "import", document=self._document(recipe), position=0
        )
        self.assertTrue(imported["success"], imported)
        recipe_id = imported["result"]["recipe"]["id"]
        result = (await self._command("get", recipe_id=recipe_id))["result"]
        groups = result["diagnostics"]
        diagnostics = {group["code"]: group for group in groups}
        positions = [
            (position["array"], position["index"])
            for group in groups
            for position in group.get("positions", [])
        ]
        self.assertEqual(len(positions), len(set(positions)))
        by_name = {
            position["name"]: group
            for group in groups
            for position in group.get("positions", [])
        }
        for name, code, manual, points in (
            ("Late grain", "grain_volume", "manual_operation", ["boil", "transfer"]),
            (
                "Untimed grain",
                "grain_volume",
                "manual_timing",
                ["mash", "boil", "transfer"],
            ),
            ("Liquid extract", "manual_operation", None, ["boil", "transfer"]),
        ):
            group = by_name[name]
            self.assertEqual(group["code"], code)
            self.assertEqual(group["severity"], "warning")
            self.assertEqual(group.get("manual_addition"), manual)
            self.assertEqual(group["extract_points"], points)
            self.assertNotIn("actions", group)
        self.assertEqual(
            set(diagnostics),
            {
                "invalid_grain",
                "grain_volume",
                "water_volumes",
                "boil_time",
                "original_gravity",
                "batch_size",
                "extract_potential",
                "manual_operation",
                "manual_timing",
            },
        )
        self.assertEqual(diagnostics["invalid_grain"]["actions"], ["start"])
        self.assertTrue(diagnostics["batch_size"]["per_liter_unavailable"])
        self.assertFalse(diagnostics["batch_size"]["planned_volume_unavailable"])
        self.assertTrue(diagnostics["invalid_grain"]["dose_scaling_limited"])
        self.assertEqual(
            diagnostics["water_volumes"]["missing_volumes"], ["mash", "sparge"]
        )
        self.assertTrue(diagnostics["water_volumes"]["scaling_unavailable"])
        self.assertEqual([x["name"] for x in by_name["Cocoa"]["positions"]], ["Cocoa"])
        self.assertEqual(
            [x["index"] for x in diagnostics["manual_timing"]["positions"]], [1]
        )
        self.assertEqual(
            diagnostics["extract_potential"]["extract_points"], ["boil", "transfer"]
        )
        self.assertTrue(
            (
                await self._command(
                    "create_form", namespace="batches", recipe_id=recipe_id
                )
            )["success"]
        )

    async def test_confirmed_style_does_not_depend_on_ranges(self) -> None:
        targets = {
            "original_gravity",
            "final_gravity",
            "ibu_estimate",
            "color_estimate",
            "alcohol_by_volume",
        }
        base = {
            key: value for key, value in self.original.items() if key not in targets
        }
        for name, category, letter, guide, expected_url in (
            (
                "Specialty IPA: Black IPA",
                21,
                "B",
                "BJCP 2021",
                "21/21B/specialty-ipa-black-ipa/",
            ),
            (
                "Specialty IPA: Belgian IPA",
                21,
                "B",
                "BJCP 2021",
                "21/21B/specialty-ipa-belgian-ipa/",
            ),
            ("Italian Grape Ale", 0, "", "BJCP 2021", ""),
            ("Unlisted variant", 21, "B", "BJCP 2021", None),
            ("Blonde Ale", 18, "A", "BJCP 2015", None),
        ):
            with self.subTest(name=name, guide=guide):
                recipe = {
                    **base,
                    "name": name,
                    "style": {
                        "name": name,
                        "category": "Beer",
                        **(
                            {"category_number": category, "style_letter": letter}
                            if letter
                            else {}
                        ),
                        "style_guide": guide,
                        "type": "beer",
                    },
                }
                imported = (
                    await self._command(
                        "import", document=self._document(recipe), position=0
                    )
                )["result"]
                self.assertNotIn("bjcp_style", imported)
                read = (await self._command("get", recipe_id=imported["recipe"]["id"]))[
                    "result"
                ]
                self.assertNotIn("style_ranges", read)
                if expected_url is None:
                    self.assertNotIn("bjcp_style", read)
                elif not expected_url:
                    self.assertEqual(
                        read["bjcp_style"],
                        {
                            "name": name,
                            "edition": 2021,
                            "code": "X3",
                        },
                    )
                else:
                    self.assertEqual(
                        read["bjcp_style"],
                        {
                            "name": name,
                            "edition": 2021,
                            "code": f"{category}{letter}",
                            "official_url": f"https://www.bjcp.org/style/2021/{expected_url}",
                        },
                    )

    async def test_water_matches_bjcp_code_without_confirming_an_ambiguous_style(
        self,
    ) -> None:
        profiles = json.loads(
            (SCHEMAS.parent / "data" / "water_profiles.json").read_text(
                encoding="utf-8"
            )
        )["profiles"]
        for name, category, letter, guide, water_code, confirmed in (
            ("Rye IPA", 21, "B", "BJCP 2021", "21B", False),
            ("Kellerbier", 27, "A", "BJCP 2021", "27A", False),
            ("Rye IPA", 21, "B", "BJCP 2015", None, False),
            ("Rye IPA", 21, "B", "Other 2021", None, False),
            ("Rye IPA", 21, "Z", "BJCP 2021", None, False),
            ("Rye IPA", 21, "", "BJCP 2021", None, False),
            ("Specialty IPA: Rye IPA", 21, "B", "BJCP 2021", "21B", True),
        ):
            with self.subTest(name=name, letter=letter, guide=guide):
                recipe = {
                    **self.original,
                    "style": {
                        "name": name,
                        "category": "Beer",
                        "category_number": category,
                        **({"style_letter": letter} if letter else {}),
                        "style_guide": guide,
                        "type": "beer",
                    },
                    "ibu_estimate": {"value": {"value": 55, "unit": "IBUs"}},
                }
                imported = (
                    await self._command(
                        "import", document=self._document(recipe), position=0
                    )
                )["result"]
                read = (await self._command("get", recipe_id=imported["recipe"]["id"]))[
                    "result"
                ]
                matching_profiles = {
                    profile["name"]
                    for profile in read["water"]["catalog"]
                    if profile.get("matches_style")
                }
                if water_code is None:
                    self.assertEqual(matching_profiles, set())
                else:
                    self.assertTrue(matching_profiles)
                    self.assertEqual(
                        matching_profiles,
                        {
                            profile["name"]
                            for profile in profiles
                            if water_code in profile["bjcp_styles"]
                        },
                    )
                if confirmed:
                    self.assertEqual(read["bjcp_style"]["name"], name)
                    self.assertIn(
                        {
                            "metric": "ibu",
                            "code": "21B",
                            "min": 50,
                            "max": 75,
                            "outside": False,
                        },
                        read["style_ranges"],
                    )
                else:
                    self.assertNotIn("bjcp_style", read)
                    self.assertNotIn("style_ranges", read)

    async def test_water_targets_survive_reimport_and_distinguish_zero_from_clear(
        self,
    ) -> None:
        imported = (
            await self._command(
                "import", document=self._document(self.original), position=0
            )
        )["result"]
        recipe_id = imported["recipe"]["id"]
        fields = {"recipe_id": recipe_id, "expected_revision": 1}
        targets = {"sulfate": 120, "chloride": 0, "potassium": 0}
        self.client = self._connect(admin=False)
        for values in (
            {"sulfate": -1},
            {"unknown": 2},
            {"potassium": True},
            {"potassium": -1},
        ):
            with self.subTest(values=values):
                invalid = await self._command(
                    "set_water_targets", **fields, values=values
                )
                self.assertEqual(invalid["error"]["code"], "invalid_water_targets")

        updated = (await self._command("set_water_targets", **fields, values=targets))[
            "result"
        ]
        self.assertEqual(updated["revision"], 2)
        stale = await self._command("set_water_targets", **fields, values={})
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        replacement = {**self.original, "name": "New BeerJSON"}
        reimported = (
            await self._command(
                "reimport",
                recipe_id=recipe_id,
                expected_revision=2,
                position=0,
                document=self._document(replacement),
            )
        )["result"]
        self.assertEqual(
            reimported["recipe"]["target_ions"], {"unit": "mg/l", "values": targets}
        )
        read = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(read["water"]["targets"], targets)

        cleared = (
            await self._command(
                "set_water_targets", recipe_id=recipe_id, expected_revision=3, values={}
            )
        )["result"]
        self.assertNotIn("target_ions", cleared["recipe"])

    async def test_water_sources_include_author_ions_and_mark_style_without_ranges(
        self,
    ) -> None:
        water = {
            "name": "Mash",
            "calcium": {"value": 20, "unit": "ppm"},
            "magnesium": {"value": 0, "unit": "ppm"},
            "sodium": {"value": 10, "unit": "mg/l"},
            "chloride": {"value": 40, "unit": "mg/l"},
            "sulfate": {"value": 150_000, "unit": "ppb"},
            "bicarbonate": {"value": 30, "unit": "ppm"},
            "amount": {"value": 20, "unit": "l"},
        }
        recipe = {
            **self.original,
            "ingredients": {
                **self.original["ingredients"],
                "water_additions": [
                    water,
                    {
                        **water,
                        "name": "Sparge",
                        "sulfate": {"value": 0, "unit": "ppm"},
                        "potassium": {"value": 23_000, "unit": "ppb"},
                    },
                    {
                        **water,
                        "name": "Invalid source",
                        "sulfate": {"value": -1, "unit": "ppm"},
                    },
                ],
            },
            "style": {
                "name": "American IPA",
                "category": "IPA",
                "category_number": 21,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        read = (await self._command("get", recipe_id=imported["recipe"]["id"]))[
            "result"
        ]
        self.assertNotIn("style_ranges", read)
        sources = read["water"]
        self.assertEqual(sources["targets"], {})
        self.assertEqual(
            [
                (source["name"], source["values"]["sulfate"])
                for source in sources["author"]
            ],
            [("Mash", 150), ("Sparge", 0)],
        )
        self.assertEqual(sources["author"][0]["values"]["magnesium"], 0)
        self.assertNotIn("potassium", sources["author"][0]["values"])
        self.assertEqual(sources["author"][1]["values"]["potassium"], 23)
        self.assertIn("diagnostics", sources["author"][0])
        by_name = {profile["name"]: profile for profile in sources["catalog"]}
        self.assertEqual(by_name["pale_hoppy"]["kind"], "functional")
        self.assertEqual(by_name["pilsen"]["kind"], "historical")
        self.assertNotIn("potassium", by_name["pilsen"]["values"])
        self.assertNotIn("mead_m00", by_name)

    async def test_mead_style_requires_consistent_beerjson_family(self) -> None:
        for style_type in (None, "beer", "mead"):
            with self.subTest(style_type=style_type):
                style = {
                    "type": style_type,
                    "style_guide": "BJCP 2026",
                    "category": "Traditional Mead",
                    "category_number": 1,
                    "style_letter": "A",
                    "name": "Custom",
                }
                recipe = {
                    **self.original,
                    "name": f"Mead with {style_type} style",
                    "type": "mead",
                    "style": style,
                    "final_gravity": {"value": 1.02, "unit": "sg"},
                }
                if style_type is None:
                    recipe.pop("style")
                recipe.pop("boil", None)
                imported = await self._command(
                    "import", document=self._document(recipe), position=0
                )
                self.assertTrue(imported["success"], imported)
                response = await self._command(
                    "get", recipe_id=imported["result"]["recipe"]["id"]
                )
                self.assertTrue(response["success"], response)
                result = response["result"]
                self.assertEqual(result["glass"], "mead_glass")
                self.assertNotIn("carbonated", result)
                self.assertEqual(
                    result["recipe"]["beerjson"].get("style"),
                    style if style_type else None,
                )
                if style_type != "mead":
                    self.assertNotIn("bjcp_style", result)
                    self.assertNotIn("style_ranges", result)
                else:
                    self.assertEqual(
                        result["bjcp_style"],
                        {
                            "family": "mead",
                            "edition": 2026,
                            "code": "M1A",
                            "name": "Dry Mead",
                            "name_ru": "Сухая медовуха",
                        },
                    )
                    self.assertEqual(
                        result["style_ranges"],
                        [
                            {
                                "metric": "final_gravity",
                                "code": "M1A",
                                "min": 0.99,
                                "max": 1.01,
                                "outside": True,
                            }
                        ],
                    )

    async def test_mead_water_recommendations_require_current_style_identity(
        self,
    ) -> None:
        recipe = {
            **self.original,
            "type": "mead",
            "ingredients": {
                **self.original["ingredients"],
                "water_additions": [
                    {
                        "name": "Author water",
                        **{
                            ion: {"value": value, "unit": "mg/l"}
                            for ion, value in {
                                "calcium": 26,
                                "magnesium": 3,
                                "sodium": 0,
                                "chloride": 29,
                                "sulfate": 34,
                                "bicarbonate": 37,
                                "potassium": 23,
                            }.items()
                        },
                    }
                ],
            },
        }
        recipe.pop("boil", None)
        for guide, style_type, letter, expected in (
            (None, "mead", "A", set()),
            ("BJCP 2026", "mead", "A", {"mead_m00", "mead_m10"}),
            ("BJCP Mead 2026", "mead", "B", {"mead_m00", "mead_m10"}),
            ("BJCP 2026", "mead", "C", {"mead_m00", "mead_m10"}),
            ("BJCP 2015", "mead", "A", set()),
            ("Custom 2026", "mead", "A", set()),
            ("BJCP 2026", "beer", "A", set()),
            ("BJCP 2026", "mead", "X", set()),
        ):
            with self.subTest(guide=guide, style_type=style_type, letter=letter):
                if guide is not None:
                    recipe["style"] = {
                        "name": "Author name",
                        "category": "Traditional Mead",
                        "category_number": 1,
                        "style_letter": letter,
                        "style_guide": guide,
                        "type": style_type,
                    }
                imported = (
                    await self._command(
                        "import", document=self._document(recipe), position=0
                    )
                )["result"]
                recipe_id = imported["recipe"]["id"]
                read = (await self._command("get", recipe_id=recipe_id))["result"]
                self.assertEqual(
                    read["process_selection"]["status"], "confirmation_required"
                )
                [author] = read["water"]["author"]
                self.assertEqual(author["values"]["potassium"], 23)
                self.assertEqual(author["diagnostics"], {})
                catalog = read["water"]["catalog"]
                self.assertEqual(
                    {
                        option["name"]
                        for option in catalog
                        if option.get("matches_style")
                    },
                    expected,
                )
                functional = {
                    option["name"]: option
                    for option in catalog
                    if option["kind"] == "functional"
                }
                self.assertEqual(
                    set(functional), {"mead_m00", "mead_m10", "mead_m01", "mead_m11"}
                )
                self.assertEqual(len(functional["mead_m00"]["values"]), 7)
                self.assertEqual(set(functional["mead_m00"]["values"].values()), {0})
                self.assertEqual(functional["mead_m11"]["values"]["potassium"], 23)
                for option in catalog:
                    self.assertEqual(option["diagnostics"], {})
                    self.assertEqual(option["styles"], [])

    async def test_extract_water_choices_preserve_beer_identity_and_explicit_zero(
        self,
    ) -> None:
        recipe = {
            **self.original,
            "type": "extract",
            "style": {
                "name": "American Light Lager",
                "category": "Standard American Beer",
                "category_number": 1,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
            "ingredients": {
                **self.original["ingredients"],
                "water_additions": [
                    {
                        "name": "Author water",
                        **{
                            ion: {"value": 20, "unit": "mg/l"}
                            for ion in (
                                "calcium",
                                "magnesium",
                                "sodium",
                                "chloride",
                                "sulfate",
                                "bicarbonate",
                                "potassium",
                            )
                        },
                    }
                ],
            },
        }
        imported = (
            await self._command("import", document=self._document(recipe), position=0)
        )["result"]
        recipe_id = imported["recipe"]["id"]
        read = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(read["bjcp_style"]["code"], "1A")
        water = read["water"]
        self.assertEqual(water["targets"], {})
        [author] = water["author"]
        self.assertEqual(author["values"]["potassium"], 20)
        self.assertEqual(author["diagnostics"], {})
        self.assertTrue(
            any(option["kind"] == "historical" for option in water["catalog"])
        )
        functional = {}
        for option in water["catalog"]:
            self.assertNotIn("matches_style", option)
            self.assertEqual(option["diagnostics"], {})
            if option["kind"] == "functional":
                functional[option["name"]] = option["values"]
                self.assertNotIn("potassium", option["values"])
        self.assertEqual(
            set(functional),
            {"extract_e00", "extract_e10", "extract_e01", "extract_e11"},
        )
        e00 = functional["extract_e00"]
        self.assertEqual(len(e00), 6)
        self.assertEqual(set(e00.values()), {0})
        response = await self._command(
            "set_water_targets",
            recipe_id=recipe_id,
            expected_revision=imported["revision"],
            values=e00,
        )
        self.assertTrue(response["success"], response)
        read = (await self._command("get", recipe_id=recipe_id))["result"]
        self.assertEqual(read["water"]["targets"], e00)

    async def test_invalid_unselected_recipe_prevents_import(self) -> None:
        bad = {**self.original, "batch_size": {"value": 20, "unit": "kg"}}
        document = self._document(self.original, bad)
        preview = await self._command("preview", document=document)
        imported = await self._command("import", document=document, position=0)
        self.assertFalse(imported["success"])
        self.assertEqual(imported["error"], preview["error"])
        self.assertEqual(imported["error"]["code"], "invalid_document")
        self.assertEqual(imported["error"]["translation_domain"], "brewery")
        self.assertEqual(
            imported["error"]["translation_placeholders"],
            {"path": "$.beerjson.recipes[1].batch_size.unit"},
        )
        self.assertEqual((await self._command("list"))["result"], [])

    async def test_non_admin_can_import(self) -> None:
        self.client = self._connect(admin=False)
        response = await self._command(
            "import", document=self._document(self.original), position=0
        )
        self.assertTrue(response["success"], response)
        [recipe] = (await self._command("list"))["result"]
        self.assertEqual(recipe["id"], response["result"]["recipe"]["id"])

    async def test_invalid_unicode_does_not_change_catalog(self) -> None:
        original = self._document(self.original)
        imported = (await self._command("import", document=original, position=0))[
            "result"
        ]
        invalid = self._document({**self.original, "author": chr(0xD800)})
        reply = await self._command(
            "reimport",
            document=invalid,
            position=0,
            recipe_id=imported["recipe"]["id"],
            expected_revision=1,
        )
        self.assertEqual(reply["error"]["code"], "invalid_document")
        self.assertEqual(
            reply["error"]["translation_placeholders"],
            {"path": "$.beerjson.recipes[0].author"},
        )
        self.assertEqual(
            (await self._command("list"))["result"], [self._recipe_entry(imported)]
        )

    async def test_non_admin_reimport_checks_revision(self) -> None:
        original = self._document(self.original)
        imported = (await self._command("import", document=original, position=0))[
            "result"
        ]
        updated = {
            **self.original,
            "name": "Updated recipe",
            "style": {
                "name": "Author's style",
                "category": "Standard American Beer",
                "category_number": 1,
                "style_letter": "A",
                "style_guide": "BJCP 2021",
                "type": "beer",
            },
        }
        fields = {
            "document": self._document(updated),
            "recipe_id": imported["recipe"]["id"],
            "position": 0,
            "expected_revision": 1,
        }
        self.client = self._connect(admin=False)
        reply = await self._command("reimport", **fields)
        self.assertTrue(reply["success"], reply)
        result = reply["result"]
        self.assertEqual(
            result,
            {"recipe": {"id": fields["recipe_id"], "beerjson": updated}, "revision": 2},
        )
        stale = await self._command("reimport", **fields)
        self.assertEqual(stale["error"]["code"], "revision_conflict")
        self.assertEqual(
            (await self._command("list"))["result"],
            [self._recipe_entry(result, "pilsner")],
        )

    async def test_registered_commands_validate_request_fields(self) -> None:
        document = self._document(self.original)
        cases = (
            ("import", {"document": document, "position": "0"}),
            (
                "reimport",
                {"document": document, "position": 0, "recipe_id": "stout"},
            ),
            ("get", {"recipe_id": "stout", "unexpected": True}),
        )
        for command, fields in cases:
            with self.subTest(command=command, fields=fields):
                response = await self._command(command, **fields)
                self.assertEqual(response["error"]["code"], "invalid_format")
        self.assertEqual((await self._command("list"))["result"], [])

    async def test_recipe_water_diagnosis_only_reports_outside_targets(self) -> None:
        for values in ({}, {"chloride": -1}, {"chloride": True}, {"unknown": 10}):
            with self.subTest(values=values):
                response = await self._command("diagnose_water_targets", values=values)
                self.assertEqual(response["error"]["code"], "invalid_format")

        achievable = await self._command(
            "diagnose_water_targets", values={"calcium": 80}
        )
        self.assertEqual(achievable["result"], {})
        impossible = await self._command(
            "diagnose_water_targets",
            values={"calcium": 80, "chloride": 0, "sulfate": 0},
        )
        self.assertEqual(set(impossible["result"]), {"calcium"})
        self.assertLess(impossible["result"]["calcium"], 75)
        self.assertEqual((await self._command("list"))["result"], [])

    async def test_potassium_diagnosis_accepts_exactly_five_mg_l_deviation(
        self,
    ) -> None:
        catalog = {
            "salts": [
                salt
                for salt in _diagnostic_salts()["salts"]
                if salt["name"] != "potassium_bicarbonate"
            ]
        }
        with patch(
            "custom_components.brewery.adapters.websocket._diagnostic_salts",
            return_value=catalog,
        ):
            at_limit = await self._command(
                "diagnose_water_targets", values={"potassium": 5}
            )
            outside = await self._command(
                "diagnose_water_targets", values={"potassium": 5.001}
            )
        self.assertEqual(at_limit["result"], {})
        self.assertEqual(outside["result"], {"potassium": 0})

    async def test_missing_yeast_rejects_import_reimport_and_legacy_start(self) -> None:
        recipe_id = await self._import_plannable_recipe()
        current = (await self._command("get", recipe_id=recipe_id))["result"]
        planned = (
            await self._batch_command(
                "create",
                recipe_id=recipe_id,
                planned_at="2026-12-07T10:00:00Z",
                mash_water_volume=10,
                sparge_water_volume=0,
                sparge_water_reserve_volume=0,
            )
        )["result"]
        batch_id = planned["batch"]["id"]
        storage = self.hass.data[STORAGE]

        for absent in (True, False):
            with self.subTest(absent=absent):
                ingredients = dict(self.original["ingredients"])
                if absent:
                    del ingredients["culture_additions"]
                else:
                    ingredients["culture_additions"] = []
                recipe = {**self.original, "ingredients": ingredients}
                request = {"document": self._document(recipe), "position": 0}
                imported = await self._command("import", **request)
                reimported = await self._command(
                    "reimport", recipe_id=recipe_id, expected_revision=1, **request
                )
                for refused in (imported, reimported):
                    self.assertEqual(refused["error"]["code"], "missing_yeast")
                    self.assertEqual(
                        refused["error"]["translation_placeholders"]["path"],
                        "$.beerjson.recipes[0].ingredients.culture_additions",
                    )
                self.assertEqual(
                    (await self._command("get", recipe_id=recipe_id))["result"], current
                )
                self.assertEqual(len((await self._command("list"))["result"]), 1)

        unchanged = await storage.async_run(lambda store: store.read("batch", batch_id))
        assert unchanged is not None
        self.assertEqual(unchanged.revision, planned["revision"])
        self.assertEqual(unchanged.payload, planned["batch"])

        def save_legacy(store: DocumentStore) -> StoredDocument[dict]:
            with store.transaction():
                record = store.read("recipe", recipe_id)
                assert record is not None
                del record.payload["beerjson"]["ingredients"]["culture_additions"]
                return store.update(
                    "recipe",
                    recipe_id,
                    record.payload,
                    summary=recipe_summary(record.payload),
                    expected_revision=1,
                )

        legacy = await storage.async_run(save_legacy)
        refused = await self._batch_command(
            "start",
            batch_id=batch_id,
            expected_revision=planned["revision"],
            expected_recipe_revision=legacy.revision,
        )
        self.assertEqual(refused["error"]["code"], "missing_yeast")
        self.assertEqual(
            await storage.async_run(lambda store: store.read("batch", batch_id)),
            unchanged,
        )
