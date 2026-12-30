"""Start and recover the optional fermentation integration's native flow."""

# ruff: noqa: TID252
import json
import logging
import re
import unicodedata
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import TYPE_CHECKING, cast

from homeassistant.data_entry_flow import FlowResultType, UnknownHandler, UnknownStep
from homeassistant.loader import IntegrationNotFound, async_get_integration

from ..documents.brew_journal import BrewJournal
from ..domain.calculations.recipe_style import bjcp_family, resolve_bjcp_style
from ..domain.density import NormalizedDensity, density_profiles
from ..domain.efsm.non_grain import is_non_grain
from ..domain.efsm.report_measurements import (
    journal_order,
    observed_density,
    transfer_observation,
)
from ..domain.efsm.top_up import portion_readings
from ..domain.efsm.transfer import fermentation_anchors, transfer_pair, yeast_names
from ..domain.quantities import Volume

if TYPE_CHECKING:
    from collections.abc import Callable, Coroutine
    from typing import Any

    from homeassistant.config_entries import ConfigFlowContext
    from homeassistant.core import HomeAssistant

    from ..documents.schema_loader import DocumentLoader
    from ..domain.calculations.recipe_style import BjcpFamily
    from ..domain.efsm.transfer import FermentationAnchor
    from ..models.generated.batch import FactualIbu
    from ..models.generated.bjcp import BjcpCatalog
    from ..models.generated.brew import Sample, StartedBrew
    from .storage import BreweryStorage


_LOGGER = logging.getLogger(__name__)


def _anchor_observation(
    brew: StartedBrew, anchor: FermentationAnchor
) -> tuple[NormalizedDensity, Sample | None] | None:
    if (portion := anchor.get("portion_id")) is not None:
        pitched_at = anchor.get("yeast_occurred_at")
        before_pitch_index = None
        observed_at = datetime.now(UTC)
        if pitched_at is not None:
            observed_at = datetime.fromisoformat(pitched_at)
            before_pitch_index = (
                next(
                    index
                    for index, entry in enumerate(brew["journal"])
                    if entry["id"] == anchor["id"]
                )
                if anchor.get("yeast_at_recording")
                and datetime.fromisoformat(anchor["occurred_at"]) == observed_at
                else next(
                    (
                        index + 1
                        for index, entry in enumerate(brew["journal"])
                        if entry["id"] == anchor.get("yeast_after_entry_id")
                    ),
                    0,
                )
            )
        _, readings = portion_readings(
            brew,
            portion,
            observed_at=observed_at,
            before_pitch_index=before_pitch_index,
        )
        if readings is not None and isinstance(readings.density, NormalizedDensity):
            # Keep the existing scoped beer payload and include mead optics
            # only from the same observation selected by the portion rules.
            sample = (
                readings.density_sample
                if brew["recipe"]["beerjson"]["type"] == "mead"
                else None
            )
            return readings.density, sample
        return None
    if "portion" in anchor or is_non_grain(brew):
        return None
    anchors = fermentation_anchors(brew)
    if anchor["type"] == "transfer":
        if len(anchors) > 1:
            # Require one density attempt before sharing the report's homogeneous
            # transfer observation across multiple devices.
            if any(row["type"] != "transfer" for row in anchors):
                return None
            attempts = sum(
                1
                for entry in brew["journal"]
                if entry["stage"] == "transfer"
                and entry.get("checkpoint") == "end"
                and (
                    (entry["type"] == "measurement" and entry["metric"] == "density")
                    or (
                        entry["type"] == "sample"
                        and ("hydrometer" in entry or "refractometer" in entry)
                    )
                )
            )
            if attempts != 1:
                return None
        return transfer_observation(brew)
    if len(anchors) != 1:
        return None
    profiles = density_profiles(brew["instruments"])
    candidate = None
    for _, _, entry in journal_order(brew):
        if entry["stage"] != anchor["stage"]:
            continue
        if entry["type"] in {
            "ingredient_added",
            "gravity_ingredient_added",
            "top_up_water_added",
            "fermenter_preparation",
        }:
            candidate = None
        elif entry.get("checkpoint") == "end":
            reading = observed_density(entry, profiles)
            if reading is not None:
                candidate = (
                    (reading, entry if entry["type"] == "sample" else None)
                    if isinstance(reading, NormalizedDensity)
                    else None
                )
    return candidate


def _proposals(brew: StartedBrew, anchor: FermentationAnchor) -> dict[str, object]:
    name = anchor.get("name")
    batch_name = brew["recipe"]["beerjson"]["name"]
    result: dict[str, object] = {
        "name": batch_name
        if not name or name == batch_name
        else f"{batch_name} — {name}",
        "start_delay_minutes": 10,
    }
    if selected := _anchor_observation(brew, anchor):
        gravity, sample = selected
        if 0.8 <= gravity.sg <= 1.5:
            result["initial_sg"] = float(
                Decimal(str(gravity.sg)).quantize(
                    Decimal("0.0001"), rounding=ROUND_HALF_UP
                )
            )
        if sample and (optics := sample.get("refractometer")):
            reading = optics["value"]["value"]
            profile = density_profiles(brew["instruments"])[optics["instrument"]]
            if 0 <= reading <= 40 and (wcf := profile.get("wcf")) is not None:
                result.update(initial_refractometer=reading, wcf=wcf)
    return result


def _description_style(
    brew: StartedBrew,
    ru: bool,
    catalog_for: Callable[[BjcpFamily], BjcpCatalog] | None,
) -> str:
    recipe = brew["recipe"]["beerjson"]
    if (style := recipe.get("style")) is None:
        return ""
    name = style["name"]
    family = bjcp_family(recipe["type"], style["type"])
    if family is None or catalog_for is None:
        return name
    try:
        catalog = catalog_for(family)
        match, code = resolve_bjcp_style(catalog, style, family=family)
        if not match or not code:
            return name
        localized = match["name"]
        if ru and family == "mead":
            localized = match.get("name_ru", localized)
        elif ru:
            normalized = "".join(
                char
                for char in unicodedata.normalize("NFKD", localized)
                if not unicodedata.category(char).startswith("M")
            )
            key = re.sub(r"[^a-z0-9]+", "_", normalized.lower()).strip("_")
            path = Path(__file__).resolve().parents[1] / "data/locales/ru.json"
            styles = json.loads(path.read_text(encoding="utf-8"))["bjcp"]["styles"]
            localized = (
                styles.get(str(catalog["edition"]), {})
                .get(code.lower(), {})
                .get(key, {})
                .get("title", localized)
            )
        return f"{localized} · BJCP {code}"
    except Exception:
        _LOGGER.warning(
            "Could not localize the fermentation recipe style", exc_info=True
        )
        return name


def _description(
    brew: StartedBrew,
    anchor: FermentationAnchor,
    factual: FactualIbu | None,
    language: str,
    catalog_for: Callable[[BjcpFamily], BjcpCatalog] | None,
) -> str:
    ru = language.split("-")[0].lower() == "ru"

    def number(value: float) -> str:
        rounded = Decimal(str(value)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
        result = format(rounded, "f").removesuffix(".0")
        return result.replace(".", ",") if ru else result

    style = _description_style(brew, ru, catalog_for)
    lines = [style] if style.strip() else []

    details: list[str] = []
    pair = transfer_pair(anchor)
    volume = pair["volume"] if pair else anchor.get("measured_volume")
    if volume is not None:
        liters = number(Volume(volume).magnitude_in("l"))
        details.append(f"Объём {liters} л" if ru else f"Volume {liters} L")
    if (index := anchor.get("yeast_index")) is not None:
        yeast = yeast_names(brew)[index]
        details.append(f"Дрожжи {yeast}" if ru else f"Yeast {yeast}")
    if details:
        lines.append(" · ".join(details))
    if factual and factual["status"] == "complete" and "ibu_42" in factual:
        ibu = number(factual["ibu_42"])
        lines.append(
            f"Расчётная горечь на 42-е сутки {ibu} IBU"
            if ru
            else f"Estimated bitterness at day 42: {ibu} IBU"
        )
    return "\n".join(lines)


def _new_form_proposals(
    brew: StartedBrew,
    anchor: FermentationAnchor,
    factual: FactualIbu | None,
    language: str,
    catalog_for: Callable[[BjcpFamily], BjcpCatalog] | None,
) -> dict[str, object]:
    result = _proposals(brew, anchor)
    try:
        description = _description(brew, anchor, factual, language, catalog_for)
    except Exception:
        _LOGGER.warning("Could not suggest a fermentation description", exc_info=True)
    else:
        if description:
            result["description"] = description
    return result


async def _async_transfer_status(
    hass: HomeAssistant, user_id: str, identity: str | None
) -> dict[str, str | float | None]:
    try:
        integration = await async_get_integration(hass, "fermentation")
    except IntegrationNotFound:
        return {"status": "unavailable"}
    if not integration.config_flow:
        return {"status": "unavailable"}
    if identity is None:
        return {"status": "new"}

    entries = hass.config_entries
    entry = entries.async_entry_for_domain_unique_id("fermentation", identity)
    if entry is not None:
        return {
            "status": "entry_exists" if entry.source == "prefill" else "unconfirmed"
        }
    flows = entries.flow.async_progress_by_handler(
        "fermentation",
        match_context={"source": "prefill", "unique_id": identity, "user_id": user_id},
    )
    if flows:
        return {
            "status": "form",
            "flow_id": flows[0]["flow_id"],
            "request_code": identity.replace("-", "")[:12],
        }
    return {"status": "unconfirmed"}


async def async_transfer_flow(
    hass: HomeAssistant,
    storage: BreweryStorage,
    loader: DocumentLoader,
    user_id: str,
    batch_id: str,
    transfer_id: str,
    *,
    action: str,
    language: str = "en",
    catalog_for: Callable[[BjcpFamily], BjcpCatalog] | None = None,
    expected_identity: str | None = None,
) -> dict[str, str | float | None]:
    """Use one server-generated UUID across retries, even before a device exists."""

    def target(
        confirmed: tuple[str, str, float | None] | None = None,
    ) -> Coroutine[Any, Any, tuple[StartedBrew, FermentationAnchor, FactualIbu | None]]:
        return storage.async_run(
            lambda store: BrewJournal(store, loader, {}).fermentation_target(
                batch_id, transfer_id, confirmed=confirmed, reserve=action == "open"
            )
        )

    if action not in {"open", "cancel", "recover", "status"}:
        raise ValueError("Unknown fermentation action")
    brew, transfer, factual = await target()
    if "fermentation_device_id" in transfer or "fermentation_entry_id" in transfer:
        return {
            "status": "linked",
            "entry_id": transfer.get("fermentation_entry_id"),
            "initial_start": transfer.get("fermentation_initial_start"),
        }

    identity = transfer.get("fermentation_batch_id")
    if action == "status":
        status = await _async_transfer_status(hass, user_id, identity)
        return {**status, "fermentation_batch_id": identity} if identity else status
    if identity is None or expected_identity not in (None, identity):
        return {"status": "unconfirmed"}
    request_code = identity.replace("-", "")[:12]
    entries = hass.config_entries
    exists = (
        entries.async_entry_for_domain_unique_id("fermentation", identity) is not None
    )
    if action == "recover" and not exists:
        return {"status": "unconfirmed"}
    opening = (
        action == "open"
        and not exists
        and not entries.flow.async_progress_by_handler(
            "fermentation",
            match_context={
                "source": "prefill",
                "unique_id": identity,
                "user_id": user_id,
            },
        )
    )
    proposals = (
        await hass.async_add_executor_job(
            _new_form_proposals, brew, transfer, factual, language, catalog_for
        )
        if opening
        else {}
    )
    context = cast(
        "ConfigFlowContext",
        {"source": "prefill", "user_id": user_id},
    )
    if name := proposals.get("name"):
        context["title_placeholders"] = {"name": f"{request_code} · {name}"}
    try:
        step = await entries.flow.async_init(
            "fermentation",
            context=context,
            data={"batch_id": identity, **proposals},
        )
    except UnknownHandler, UnknownStep:
        return {"status": "unavailable"}
    if step["type"] is FlowResultType.FORM:
        if not opening:
            entries.flow.async_abort(step["flow_id"])
            return {"status": "unconfirmed"}
        return {
            "status": "form",
            "flow_id": step["flow_id"],
            "request_code": request_code,
            "fermentation_batch_id": identity,
        }
    if step["type"] is not FlowResultType.ABORT:
        return {"status": "unavailable"}
    details = step.get("description_placeholders") or {}
    if step["reason"] == "already_in_progress" and details.get("active_flow_id"):
        return {
            "status": "form",
            "flow_id": details["active_flow_id"],
            "request_code": request_code,
            "fermentation_batch_id": identity,
        }
    if step["reason"] != "already_created" or details.get("batch_id") != identity:
        return {"status": "unavailable"}
    entry_id = details["entry_id"]
    initial_start = float(value) if (value := details.get("initial_start")) else None
    await target((identity, entry_id, initial_start))
    return {"status": "linked", "entry_id": entry_id, "initial_start": initial_start}
