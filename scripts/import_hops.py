"""Normalize the pinned official hop inputs offline (run as a Python module)."""

import argparse
import hashlib
import json
import re
import subprocess
from collections import Counter
from decimal import Decimal
from pathlib import Path

from .catalog_validation.schemas import (
    DATA,
    finite_number,
    load_validators,
    unique_object,
)

RESOURCE = (
    "https://www.data.gouv.fr/api/1/datasets/r/74e8a983-b002-4072-8549-e94bb695bf1f"
)
EXPORT = (
    "https://listehoublon.fr/wp-content/uploads/listehoublon-donnees/"
    "listehoublon-varietes.json?date=2026-12-26"
)
IHGC = (
    "https://www.hopfenforschung.de/wp-content/uploads/2026/11/"
    "2026-IHGC-hop-variety-list_final.pdf"
)
EXPORT_SHA = "8173fd2d4ea7f558f54af5bb46f037682724d2b16e35e19ca56b425368c4925c"
IHGC_SHA = "63c68d1585826f8793374a5f551417a988e6a21bf38372ca1886f3bdee33a316"
RETENTION = re.compile(
    r"Conserve (\d+(?:,\d+)?)(?: à (\d+(?:,\d+)?))? % "
    r"de ses acides alpha après 6 mois à 20 °C"
)
# Match the assignment and code columns on both single- and multi-line entries.
CODE_ROW = re.compile(r" {2,}(?:aroma|bitter) +([A-Z0-9]{3})(?: |$)")


def pinned_bytes(path, expected):
    """Read the exact input bytes recorded for this import."""
    content = path.read_bytes()
    actual = hashlib.sha256(content).hexdigest()
    if actual != expected:
        raise ValueError(f"{path}: SHA-256 {actual}, expected {expected}")
    return content


def measurement(bounds):
    """Classify published bounds without filling missing values."""
    if bounds is None:
        return {"kind": "unknown"}
    lower, upper = bounds["min"], bounds["max"]
    if lower is None and upper is None:
        return {"kind": "unknown"}
    if (
        type(lower) not in (int, float)
        or type(upper) not in (int, float)
        or not 0 <= lower <= upper <= 100
    ):
        raise ValueError(f"invalid percentage bounds: {bounds!r}")
    if lower == upper:
        return {"kind": "point", "value": lower}
    return {"kind": "range", "min": lower, "max": upper}


def storage(text):
    """Convert explicit alpha retention while preserving the original text."""
    match = RETENTION.fullmatch(" ".join(text.split())) if text else None
    if match is None:
        return {"text": text, "loss_pct": measurement(None), "applicability": "unknown"}
    lower, upper = (
        Decimal(part.replace(",", ".")) for part in (match[1], match[2] or match[1])
    )
    loss = measurement({"min": float(100 - upper), "max": float(100 - lower)})
    return {
        "text": text,
        "loss_pct": loss,
        "applicability": "outside_model" if lower == 0 else "approximate",
    }


def identity(record, codes, source_counts):
    """Keep the original code and record the independent IHGC check."""
    code = record["code_ihgc"]
    warnings = []
    aliases = []
    if record["slug"] == "terrasurge":
        if (
            code is not None
            or record["reference_officielle"] != "HBC 1325 (réf. obtenteur)"
        ):
            raise ValueError("TerraSurge source identity changed")
        verified_code, check = "TSU", "verified_alias"
        aliases = ["HBC 1325"]
    elif code is None:
        verified_code, check = None, "no_code"
    elif code in codes:
        verified_code, check = code, "listed_code"
        if source_counts[code] > 1:
            warnings.append("IHGC code is shared by multiple source cards.")
        if code == "NBR":
            aliases = ["WFB 135"]
    else:
        verified_code, check = None, "unlisted_code"
        warnings.append("Source code is absent from the IHGC 2026 code column.")
        if record["slug"] == "pahto" and code == "682":
            warnings.append("HBC 682 identifies TerraFlux (TFL) in IHGC 2026.")
    return {
        "source_code": code,
        "ihgc_2026_code": verified_code,
        "check": check,
        "aliases": aliases,
        "warnings": warnings,
    }


def normalize(raw, ihgc_text):
    """Build the deterministic catalog from the two pinned inputs."""
    codes = {match[1] for match in CODE_ROW.finditer(ihgc_text)}
    for row in (
        r"(?m)^TerraSurgeTM +HBC 1325 +bitter +TSU ",
        r"(?m)^TerraFluxTM +HBC 682 +bitter +TFL ",
        r"(?m)^Northern Brewer +WFB 135 +aroma +NBR ",
    ):
        if not re.search(row, ihgc_text):
            raise ValueError(f"IHGC identity row missing: {row}")
    meta = raw["meta"]
    records = raw["varietes"]
    if len(records) != meta["nombre_de_varietes"] or len(records) != len(
        {record["slug"] for record in records}
    ):
        raise ValueError("source record count or slug uniqueness check failed")
    if not meta["licence"].startswith("CC BY 4.0 "):
        raise ValueError("source license changed")
    source_counts = Counter(record["code_ihgc"] for record in records)
    cards = []
    for record in sorted(records, key=lambda row: row["slug"]):
        chemistry = record["chimie"]
        cards.append(
            {
                "slug": record["slug"],
                "name": record["nom"],
                "url": record["url"],
                "countries": record["pays"],
                "usage": record["usage"],
                "source_reference": record["reference_officielle"],
                "source_status": record["statut_reference"],
                "source_warning": record["avertissement"],
                "identity": identity(record, codes, source_counts),
                "aa_pct": measurement(chemistry["acides_alpha_pct"]),
                "ba_pct": measurement(chemistry["acides_beta_pct"]),
                "storage": storage(record["culture"]["conservation"]),
            }
        )
    return {
        "source": {
            "key": "listehoublon",
            "attribution": "Listehoublon.fr / HOPSTOCK",
            "url": meta["site"],
            "resource_url": RESOURCE,
            "retrieved_url": EXPORT,
            "license": "CC BY 4.0",
            "license_url": "https://creativecommons.org/licenses/by/4.0/",
            "produced_at": meta["produit_le"],
            "content_updated_at": meta["derniere_mise_a_jour_des_donnees"],
            "sha256": EXPORT_SHA,
            "ihgc_code_edition": "2025",
            "notes": meta["notes"],
            "transformations": [
                "Selected catalog fields, sorted by source slug.",
                "Classified acid bounds and converted explicit AA retention to losses.",
                "Checked identity codes and selected aliases against IHGC 2026.",
            ],
        },
        "ihgc": {
            "edition": "2026",
            "url": IHGC,
            "retrieved_url": f"{IHGC}?download=1",
            "sha256": IHGC_SHA,
        },
        "storage_conditions": (
            "Six months at 20 °C. Hop form, atmosphere, packaging and exact duration "
            "in days are unknown. Quantitative values approximate the aging model reference."
        ),
        "cards": cards,
    }


def main():
    """Generate and validate the catalog before writing it."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path)
    parser.add_argument("ihgc", type=Path)
    parser.add_argument("--output", type=Path, default=DATA / "hops.json")
    args = parser.parse_args()
    raw = json.loads(
        pinned_bytes(args.export, EXPORT_SHA).decode("utf-8"),
        object_pairs_hook=unique_object,
        parse_float=finite_number,
        parse_constant=finite_number,
    )
    pdf = pinned_bytes(args.ihgc, IHGC_SHA)
    result = subprocess.run(
        ["pdftotext", "-layout", "-", "-"],  # noqa: S607
        input=pdf,
        capture_output=True,
        check=True,
    )
    catalog = normalize(raw, result.stdout.decode("utf-8"))
    load_validators()["hops.json"].validate(catalog)
    args.output.write_text(
        json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    main()
