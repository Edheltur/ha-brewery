"""Verify server lookup against the packaged hop catalog."""

from dataclasses import replace
from unittest import TestCase

from custom_components.brewery.documents.hop_catalog import (
    hop_candidates,
    hop_card_details,
)


class HopCatalogLookupTests(TestCase):
    def test_base_name_alias_and_code_preserve_four_distinct_cards(self):
        variants = hop_candidates(name="  nOrThErN\u00a0  Brewer  ")
        self.assertEqual(
            [candidate.key.slug for candidate in variants],
            [
                "northern-brewer",
                "northern-brewer-gr",
                "northern-brewer-uk",
                "northern-brewer-usa",
            ],
        )
        self.assertEqual(len({(v.name, v.catalog_countries) for v in variants}), 4)
        self.assertEqual(hop_candidates(name="WFB 135"), variants)
        self.assertEqual(hop_candidates(name="WFB135"), variants)
        self.assertEqual(hop_candidates(name="NorthernBrewer"), ())
        self.assertEqual(hop_candidates(ihgc=" nbr "), variants)
        self.assertEqual(hop_candidates(name="WFB 135", ihgc="NBR"), variants)
        self.assertEqual(hop_candidates(name="Northern Brewer (UK)"), variants[2:3])

    def test_checked_codes_do_not_inherit_missing_or_conflicting_source_codes(self):
        (surge,) = hop_candidates(ihgc="TSU")
        self.assertIsNone(surge.identity["source_code"])
        self.assertEqual(hop_candidates(name="hbc  1325"), (surge,))
        self.assertEqual(hop_candidates(name="HBC1325"), (surge,))
        self.assertEqual(hop_candidates(name="TerraSurge"), (surge,))
        (pahto,) = hop_candidates(name="Pahto")
        self.assertEqual(pahto.identity["source_code"], "682")
        self.assertIsNone(pahto.identity["ihgc_2026_code"])
        self.assertTrue(pahto.identity["warnings"])
        self.assertEqual(hop_candidates(ihgc="682"), ())
        self.assertEqual(hop_candidates(ihgc="TFL"), ())
        self.assertEqual(hop_candidates(name="HBC 682"), ())
        self.assertEqual(hop_candidates(name="HBC682"), ())
        self.assertEqual(hop_candidates(name="682"), ())

    def test_trademark_signs_do_not_change_name_matching(self):
        (amarillo,) = hop_candidates(name="Amarillo VGXP01")
        self.assertEqual(amarillo.key.slug, "amarillo-vgxp01")
        self.assertEqual(amarillo.name, "Amarillo™ VGXP01")
        self.assertEqual(hop_candidates(name="Amarillo™ VGXP01"), (amarillo,))
        self.assertEqual(hop_candidates(name="Amarillo® VGXP01"), (amarillo,))
        self.assertEqual(hop_candidates(name="AmarilloVGXP01"), ())

    def test_blank_or_unknown_code_does_not_block_name_matches(self):
        pahto = hop_candidates(name="Pahto")
        self.assertTrue(pahto)
        for code in (None, "", " ", "no-such-code"):
            with self.subTest(code=code):
                self.assertEqual(hop_candidates(ihgc=code), ())
                self.assertEqual(hop_candidates(name="Pahto", ihgc=code), pahto)
        self.assertEqual(hop_candidates(name="no-such-variety"), ())

    def test_exact_key_and_returned_data_are_independent_of_future_reads(self):
        (candidate,) = hop_candidates(name="Northern Brewer (UK)")
        key = candidate.key
        details = hop_card_details(key)
        assert details is not None
        self.assertEqual(details.key, key)
        self.assertEqual(details.source["key"], key.source)
        self.assertEqual(details.source["produced_at"], key.version)
        self.assertEqual(details.card["slug"], key.slug)
        self.assertEqual(
            details.card["storage"]["loss_pct"], {"kind": "point", "value": 23}
        )
        self.assertEqual(details.ihgc["edition"], "2026")

        for missing in (
            replace(key, source="other"),
            replace(key, slug="former-slug"),
            replace(key, version="previous-version"),
        ):
            with self.subTest(key=missing):
                self.assertIsNone(hop_card_details(missing))
        self.assertEqual(details.card["name"], candidate.name)

        candidate.identity["aliases"].clear()
        details.card["storage"]["loss_pct"] = {"kind": "unknown"}
        details.source["notes"].clear()
        reread = hop_card_details(key)
        assert reread is not None
        self.assertNotEqual(details.card["storage"], reread.card["storage"])
        self.assertTrue(reread.source["notes"])
        self.assertEqual(
            hop_candidates(name="Northern Brewer (UK)")[0].identity["aliases"],
            ["WFB 135"],
        )
