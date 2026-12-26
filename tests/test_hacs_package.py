import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from zipfile import ZipFile

from scripts import build, check_package


class HacsPackageTest(TestCase):
    def setUp(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory()))
        component = root / "custom_components/brewery"
        dist = root / "dist"
        self.card = dist / "card"
        self.archive = dist / "brewery.zip"
        generated = component / "models/generated"
        model_files = {Path("__init__.py"), Path("process.py")}
        self.enterContext(
            patch.multiple(
                build,
                ROOT=root,
                COMPONENT=component,
                DIST=dist,
                CARD=self.card,
                GENERATED=generated,
                ARCHIVE=self.archive,
            )
        )
        self.enterContext(patch.object(build, "model_files", return_value=model_files))
        self.enterContext(
            patch.multiple(
                check_package, COMPONENT=component, GENERATED=generated, CARD=self.card
            )
        )
        self.enterContext(
            patch.object(check_package, "model_files", return_value=model_files)
        )

        self._write(component / "config_flow.py")
        self._write(component / "models/generated/__init__.py")
        self.model = component / "models/generated/process.py"
        self._write(self.model)
        self._write(component / "schemas/recipe.json", '{"examples": [{}]}')
        self._write(
            component / "documents/schema_loader.py",
            "class DocumentLoader:\n    def recipe_payload(self, recipe): pass\n",
        )
        locale = "custom_components/brewery/data/locales/en.json"
        self._write(root / locale, "{}")
        attribution = {
            "attribution": "Listehoublon.fr / HOPSTOCK",
            "resource_url": "https://example.test/hops.json",
            "license": "CC BY 4.0",
            "license_url": "https://creativecommons.org/licenses/by/4.0/",
            "produced_at": "2026-12-26T04:10:00+00:00",
        }
        self._write(component / "data/hops.json", json.dumps({"source": attribution}))
        self._write(component / "THIRD_PARTY.md", "\n".join(attribution.values()))

        manifest = {
            "frontend/brewery-card.ts": {
                "file": "brewery-card.js",
                "dynamicImports": [locale],
            },
            locale: {"file": "en.js", "imports": ["_shared.js"]},
            "_shared.js": {
                "file": "shared.js",
                "css": ["shared.css"],
                "assets": ["font.woff2"],
            },
        }
        self._write(self.card / ".vite/manifest.json", json.dumps(manifest))
        for filename in (
            "brewery-card.js",
            "brewery-card.css",
            "THIRD-PARTY-LICENSES.md",
            "en.js",
            "shared.js",
            "shared.css",
            "font.woff2",
            "obsolete.js",
        ):
            self._write(self.card / filename)

    @staticmethod
    def _write(path: Path, content: str = "") -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def test_incomplete_card_and_models_are_rejected(self) -> None:
        (self.card / "shared.js").unlink()
        with self.assertRaisesRegex(SystemExit, r"shared\.js"):
            build.main()
        self.assertFalse(self.archive.exists())

        self.model.unlink()
        with self.assertRaisesRegex(SystemExit, r"process\.py"):
            build.main()
        self.assertFalse(self.archive.exists())

    def test_packages_transitive_assets_and_rejects_missing_zip_member(self) -> None:
        build.main()
        check_package.check_package(self.archive)

        broken = self.archive.with_name("missing.zip")
        with ZipFile(self.archive) as source, ZipFile(broken, "w") as target:
            names = source.namelist()
            self.assertIn("frontend/shared.js", names)
            self.assertIn("frontend/shared.css", names)
            self.assertIn("frontend/font.woff2", names)
            self.assertNotIn("frontend/obsolete.js", names)
            self.assertNotIn("frontend/.vite/manifest.json", names)
            for name in names:
                if name != "frontend/shared.js":
                    target.writestr(name, source.read(name))

        with self.assertRaisesRegex(SystemExit, r"missing: frontend/shared\.js"):
            check_package.check_package(broken)

    def test_rejects_packaged_notice_without_catalog_attribution(self) -> None:
        build.main()
        broken = self.archive.with_name("missing-attribution.zip")
        with ZipFile(self.archive) as source, ZipFile(broken, "w") as target:
            for name in source.namelist():
                content = b"" if name == "THIRD_PARTY.md" else source.read(name)
                target.writestr(name, content)

        with self.assertRaisesRegex(SystemExit, "attribution missing"):
            check_package.check_package(broken)
