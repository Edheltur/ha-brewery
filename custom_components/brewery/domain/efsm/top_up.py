"""Record water added during the boil to adjust wort gravity."""

from dataclasses import dataclass
from datetime import datetime
from decimal import ROUND_HALF_UP, Context, Decimal
from math import fsum, isfinite
from typing import TYPE_CHECKING, get_args

from custom_components.brewery.domain.density import (
    DensityUnavailable,
    density_profiles,
    extract_from_sg,
    gravity_sg,
)
from custom_components.brewery.domain.density_correction import (
    boil_down_volume,
    close_to_target,
    density_correction,
    in_correction_range,
)
from custom_components.brewery.domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    WATER_DENSITY_AT_20_C,
    TemperedVolume,
    with_temperature,
)
from custom_components.brewery.models.generated.vendor.beerjson.measureable_units import (
    VolumeUnitType,
)

from .addition_timing import build_action_time_plan, recipe_dose, recipe_ingredient
from .non_grain import final_composition_stage, is_non_grain
from .portions import (
    is_kettle_residual,
    portion_labels,
    portion_parameters,
    require_portion,
)
from .report_measurements import journal_order, observed_density
from .transfer import fermentation_anchors, pitch_index, transfer_name

_TOP_UP_STEP_L = Decimal("0.1")
_VOLUME_UNITS = frozenset(get_args(VolumeUnitType.__value__))

if TYPE_CHECKING:
    from collections.abc import Mapping

    from custom_components.brewery.domain.density import NormalizedDensity
    from custom_components.brewery.domain.efsm import StageState
    from custom_components.brewery.models.generated.batch import Batch
    from custom_components.brewery.models.generated.brew import (
        Measurement1,
        Sample,
        StartedBrew,
    )
    from custom_components.brewery.models.generated.process import Action


@dataclass(frozen=True, slots=True)
class KettleReadings:
    """Latest intermediate facts and any additions made after each."""

    volume_l: float | None
    volume_estimated: bool
    density: NormalizedDensity | DensityUnavailable | None
    density_stale: bool
    target_sg: float | None
    density_sample: Sample | None = None

    @property
    def fresh_volume_l(self) -> float | None:
        """Return the usable measured V20 for a correction."""
        volume = self.volume_l
        if (
            volume is None
            or not isfinite(volume)
            or volume <= 0
            or self.volume_estimated
        ):
            return None
        return volume

    @property
    def fresh_gravity(self) -> NormalizedDensity | None:
        """Return the normalized reading for the current composition."""
        if self.density_stale or isinstance(self.density, DensityUnavailable):
            return None
        return self.density

    def correction_basis(self) -> str | tuple[float, float, float]:
        """Resolve the normalized volume, source SG and target SG."""
        target = self.target_sg
        if target is None:
            return "missing_dilution_target"
        volume, density = self.fresh_volume_l, self.fresh_gravity
        if volume is None or density is None:
            return "missing_dilution_inputs"

        sg = density.sg
        if not (in_correction_range(sg) and in_correction_range(target)):
            return "density_correction_out_of_range"
        return volume, sg, target

    def dilution_offer(self) -> dict[str, object]:
        """Describe the result without treating the modeled volume as a reading."""
        basis = self.correction_basis()
        if isinstance(basis, str):
            return {"reason": basis}
        volume, sg, target = basis
        offer: dict[str, object] = {"close_to_target": close_to_target(sg, target)}
        if sg <= target:
            if sg < target:
                offer["can_raise_gravity"] = True
            return {**offer, "reason": "dilution_not_needed"}

        correction = density_correction(volume, sg, target, extract_fraction=0)
        if correction is None:
            return {"reason": "missing_dilution_inputs"}
        liters = Decimal(str(correction.added_kg / WATER_DENSITY_AT_20_C))
        key = "top_up_below_step"
        if liters >= _TOP_UP_STEP_L / 2:
            key = "recommended_top_up_volume"
            liters = liters.quantize(
                _TOP_UP_STEP_L, context=Context(prec=310, rounding=ROUND_HALF_UP)
            )
        offer[key] = with_temperature(
            {"value": float(liters), "unit": "l"}, REFERENCE_TEMPERATURE_C
        )
        offer["correction_final_volume_l"] = correction.final_volume_l
        return offer


def _positive_dose(amount: Mapping[str, object] | None) -> bool:
    return (
        amount is not None
        and isinstance(value := amount.get("value"), int | float)
        and value > 0
    )


def _affects_kettle_composition(
    brew: StartedBrew, kind: str, index: int, amount: Mapping[str, object] | None
) -> bool:
    if amount is None or not _positive_dose(amount):
        return False
    if kind == "fermentable":
        return True
    if kind != "miscellaneous" or amount.get("unit") not in _VOLUME_UNITS:
        return False
    ingredient = recipe_ingredient(brew, kind, index)
    return ingredient is not None and ingredient.get("type") == "spice"


def kettle_readings(
    brew: StartedBrew, stage: str, *, observed_at: datetime
) -> KettleReadings:
    """Recompute the display and freshness from the journal as of the query."""
    volume: Measurement1 | None = None
    density: NormalizedDensity | DensityUnavailable | None = None
    additions: list[float] = []
    volume_additions: tuple[float, ...] = ()
    density_stale = False
    composition_changed = False
    volume_stale = False
    profiles = density_profiles(brew["instruments"])
    include_end = stage == "boil" and not is_non_grain(brew)
    for occurred_at, _, entry in reversed(journal_order(brew)):
        if entry["stage"] != stage or occurred_at > observed_at:
            continue
        if entry["type"] == "top_up_water_added":
            additions.append(
                TemperedVolume(entry["volume"]).liters_at(REFERENCE_TEMPERATURE_C)
            )
            continue
        if entry["type"] == "gravity_ingredient_added" or (
            entry["type"] == "ingredient_added"
            and entry["ingredient_kind"] != "acid"
            and _affects_kettle_composition(
                brew,
                entry["ingredient_kind"],
                entry["recipe_addition_index"],
                recipe_dose(brew, entry),
            )
        ):
            composition_changed = True
        if "checkpoint" in entry and (
            not include_end or entry.get("checkpoint") != "end"
        ):
            continue
        if (
            volume is None
            and entry["type"] == "measurement"
            and entry["metric"] == "volume"
        ):
            volume = entry
            volume_additions = tuple(additions)
            volume_stale = composition_changed
        if density is None:
            density = observed_density(entry, profiles)
            if density is not None:
                density_stale = bool(additions) or composition_changed
        if volume is not None and density is not None:
            break

    target = brew["recipe"]["beerjson"].get("original_gravity")
    target_sg = (
        gravity_sg(target["value"], target["unit"]) if target is not None else None
    )
    volume_l = None
    if volume is not None and not volume_stale:
        try:
            measured = TemperedVolume(volume["value"]).liters_at(
                REFERENCE_TEMPERATURE_C
            )
            volume_l = fsum((measured, *volume_additions))
        except ValueError, OverflowError:
            pass
    return KettleReadings(
        volume_l, bool(volume_additions), density, density_stale, target_sg
    )


def _boil_correction_offer(
    brew: StartedBrew,
    readings: KettleReadings,
    observed_at: datetime,
) -> dict[str, object]:
    additions = [
        entry
        for time, _, entry in journal_order(brew)
        if time <= observed_at and entry["type"] == "ingredient_added"
    ]
    confirmed = {
        (entry["ingredient_kind"], entry["recipe_addition_index"])
        for entry in additions
        if entry["ingredient_kind"] != "acid"
    }
    if any(
        row.stage in {"boil", "cooling"}
        and row.command is not None
        and (addition := row.addition) is not None
        and (addition.kind, addition.index) not in confirmed
        and _affects_kettle_composition(
            brew,
            addition.kind,
            addition.index,
            addition.amount,
        )
        for row in build_action_time_plan(brew)
    ):
        return {"reason": "boil_correction_pending_additions"}

    basis = readings.correction_basis()
    if isinstance(basis, str):
        offer: dict[str, object] = {"reason": basis}
        if basis == "missing_dilution_inputs":
            fresh_volume = readings.fresh_volume_l is not None
            fresh_gravity = readings.fresh_gravity is not None
            if fresh_volume != fresh_gravity:
                offer["missing_reading"] = "gravity" if fresh_volume else "volume"
        return offer
    volume, sg, target_sg = basis
    if close_to_target(sg, target_sg):
        return {"close_to_target": True}
    if sg > target_sg:
        return readings.dilution_offer()

    target_l = boil_down_volume(volume, sg, target_sg)
    if target_l is None:
        return {"reason": "missing_dilution_inputs"}

    return {
        "boil_down": {
            "target_l": target_l,
            "evaporate_l": volume - target_l,
            "hops_added": any(
                entry["ingredient_kind"] == "hop"
                and _positive_dose(recipe_dose(brew, entry))
                for entry in additions
            ),
        }
    }


def _composition_change(entry: Mapping[str, object]) -> bool:
    return entry["type"] in {
        "ingredient_added",
        "mash_water_added",
        "sparge_water_added",
    } or (
        entry["type"] == "operation_completed"
        and entry.get("action") == "record_steeping"
    )


def affects_pitch_composition(entry: Mapping[str, object]) -> bool:
    """Identify facts that can invalidate a pre-pitch gravity."""
    return _composition_change(entry) or entry["type"] in {
        "top_up_water_added",
        "gravity_ingredient_added",
    }


def _portion_pitched(brew: StartedBrew, portion: str, observed_at: datetime) -> bool:
    return any(
        entry.get("portion_id") == portion
        and (when := entry.get("yeast_occurred_at")) is not None
        and datetime.fromisoformat(when) <= observed_at
        for entry in fermentation_anchors(brew)
    )


def portion_readings(
    brew: StartedBrew,
    portion: str,
    *,
    observed_at: datetime,
    before_pitch_index: int | None = None,
) -> tuple[str, KettleReadings | None]:
    """Resolve the latest comparable pair for one named portion."""
    if portion not in portion_labels(brew):
        return "unconfirmed_og_basis", None
    if before_pitch_index is None and _portion_pitched(brew, portion, observed_at):
        return "yeast_pitched", None
    ordered = journal_order(brew)
    if before_pitch_index is not None and any(
        moment == observed_at
        and entry.get("portion_id") in {None, portion}
        and (before_pitch_index == 0 or entry.get("pitch_order_uncertain"))
        and affects_pitch_composition(entry)
        for moment, _, entry in ordered
    ):
        return "missing_dilution_inputs", None
    profiles = density_profiles(brew["instruments"])
    confirmed = False
    can_confirm = True
    fresh = True
    volume = None
    volume_seen = False
    density = None
    sample = None
    for moment, index, entry in reversed(ordered):
        if (
            moment > observed_at
            or (
                moment == observed_at
                and before_pitch_index is not None
                and index >= before_pitch_index
            )
            or entry.get("portion_id") not in {None, portion}
        ):
            continue
        kind = entry["type"]
        if _composition_change(entry):
            can_confirm = False
            fresh = False
        elif (
            kind in {"top_up_water_added", "gravity_ingredient_added"}
            or (
                kind == "transfer"
                and entry.get("portion_id") == portion
                and before_pitch_index is None
            )
            or (
                entry["type"] == "transition"
                and entry["stage"] in {"boil", "heating"}
                and entry["to"] == "cooling"
            )
        ):
            fresh = False
        elif (
            entry["type"] == "operation_completed"
            and entry["action"] == "confirm_og_basis"
            and entry.get("portion_id") == portion
            and can_confirm
        ):
            confirmed = True
        elif fresh and entry.get("portion_id") == portion:
            if (
                entry["type"] == "measurement"
                and entry["metric"] == "volume"
                and not volume_seen
                and not is_kettle_residual(entry)
            ):
                volume_seen = True
                try:
                    volume = TemperedVolume(entry["value"]).liters_at(
                        REFERENCE_TEMPERATURE_C
                    )
                except ValueError:
                    volume = None
            if density is None:
                density = observed_density(entry, profiles)
                sample = (
                    entry if density is not None and entry["type"] == "sample" else None
                )
        if confirmed and (not fresh or (volume is not None and density is not None)):
            break
    if not confirmed:
        return "unconfirmed_og_basis", None
    target = brew["recipe"]["beerjson"].get("original_gravity")
    target_sg = (
        gravity_sg(target["value"], target["unit"]) if target is not None else None
    )
    readings = KettleReadings(volume, False, density, False, target_sg, sample)
    return _portion_status(readings), readings


def _portion_status(readings: KettleReadings) -> str:
    target_sg, volume, density = readings.target_sg, readings.volume_l, readings.density
    if target_sg is None or target_sg <= 1:
        return "missing_dilution_target"
    if volume is None or density is None or isinstance(density, DensityUnavailable):
        return "missing_dilution_inputs"
    if density.sg <= target_sg:
        return "dilution_not_needed"
    return "comparable"


def _portion_offers(
    brew: StartedBrew, stage: str, observed_at: datetime
) -> dict[str, object]:
    names = portion_labels(brew)
    offers: dict[str, object] = {}
    ready = final_composition_stage(brew, stage)
    for name, label in names.items():
        reason, readings = (
            portion_readings(brew, name, observed_at=observed_at)
            if ready
            else ("unconfirmed_og_basis", None)
        )
        offer = (
            readings.dilution_offer() if readings is not None else {"reason": reason}
        )
        offers[name] = {**offer, "label": label}
    return offers


def preview_gravity_raise(
    brew: StartedBrew,
    stage: str,
    portion_id: str | None,
    extract_percent: float,
    *,
    observed_at: datetime,
) -> dict[str, object]:
    """Calculate a non-persistent addition from the same basis as dilution."""
    if isinstance(extract_percent, bool) or not 0 <= extract_percent <= 100:
        return {"outcome": "invalid_extract"}
    if is_non_grain(brew):
        if portion_id is None or not final_composition_stage(brew, stage):
            return {"outcome": "unavailable"}
        _, readings = portion_readings(brew, portion_id, observed_at=observed_at)
        if readings is None:
            return {"outcome": "unavailable"}
    else:
        if portion_id is not None or stage == "boil":
            return {"outcome": "unavailable"}
        readings = kettle_readings(brew, stage, observed_at=observed_at)

    basis = readings.correction_basis()
    if isinstance(basis, str):
        return {"outcome": "unavailable"}
    volume, sg, target = basis
    if sg >= target:
        return {"outcome": "unavailable"}

    if extract_percent <= extract_from_sg(target):
        return {"outcome": "unreachable"}
    result = density_correction(
        volume, sg, target, extract_fraction=extract_percent / 100
    )
    if result is None or not isfinite(result.added_kg * 1000):
        return {"outcome": "unavailable"}
    return {
        "outcome": "calculated",
        "dose_g": result.added_kg * 1000,
        "final_volume_l": result.final_volume_l,
        "close_to_target": close_to_target(sg, target),
    }


class TopUpWaterHandler:
    """Always allow entry of the actual addition during the configured stage."""

    def validate(self, action: Action) -> None:
        """Check that the handler is bound to the top-up action."""
        if action["type"] != "top_up_water":
            raise ValueError("Expected a water top-up action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object]:
        """Offer manual entry and a recommendation when readings are comparable."""
        parameters: dict[str, object] = {
            "default_temperature": {"value": REFERENCE_TEMPERATURE_C, "unit": "C"}
        }
        brew = context["brew"]
        if "recipe_id" not in brew and is_non_grain(brew):
            parameters.update(portion_parameters(brew))
            parameters["portion_offers"] = _portion_offers(
                brew, state.stage, observed_at
            )
        elif "recipe_id" not in brew:
            readings = kettle_readings(brew, state.stage, observed_at=observed_at)
            if state.stage == "boil":
                parameters["boil_correction"] = True
                parameters.update(_boil_correction_offer(brew, readings, observed_at))
            else:
                parameters.update(readings.dilution_offer())
            if (
                isinstance(readings.density, DensityUnavailable)
                and not readings.density_stale
            ):
                parameters["density_unavailable"] = readings.density
            parameters["kettle"] = {
                "volume_l": readings.volume_l,
                "volume_estimated": readings.volume_estimated,
                "density_sg": readings.density.sg
                if readings.density is not None
                and not isinstance(readings.density, DensityUnavailable)
                else None,
                "density_stale": readings.density_stale,
                "target_sg": readings.target_sg,
            }
        return parameters

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """Check if any water was added during the stage."""
        brew = context["brew"]
        return "recipe_id" not in brew and any(
            entry["type"] == "top_up_water_added" and entry["stage"] == state.stage
            for entry in brew["journal"]
        )

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Build the actual addition for validation by the brew journal."""
        fields = {"volume"}
        portion: dict[str, object] = {}
        if parameters.get("portion_required"):
            fields.update(payload.keys() & {"portion_id"})
            if payload.get("portion_id") not in (None, ""):
                portion["portion_id"] = require_portion(
                    payload["portion_id"], parameters.get("portion_options")
                )
            if payload.get("from_reserve") is True:
                fields.add("from_reserve")
                portion["from_reserve"] = True
        if payload.keys() != fields:
            raise ValueError("Expected the actual top-up volume with temperature")
        return {"type": "top_up_water_added", "volume": payload["volume"], **portion}


def validate_gravity_ingredient(
    brew: StartedBrew, entry: Mapping[str, object], *, journal_index: int
) -> None:
    """Reject an addition whose own portion has already been pitched."""
    portion = entry.get("portion_id")
    moment = datetime.fromisoformat(str(entry["occurred_at"]))
    if is_non_grain(brew):
        require_portion(portion, portion_labels(brew))
    for anchor in fermentation_anchors(brew):
        if anchor.get("portion_id") != portion:
            continue
        if stamp := anchor.get("yeast_occurred_at"):
            pitch = datetime.fromisoformat(stamp)
            if moment > pitch or (
                moment == pitch
                and (
                    entry.get("pitch_order_uncertain")
                    or journal_index >= pitch_index(brew, anchor, pitch)
                )
            ):
                raise ValueError("Density correction ingredients must precede pitching")


class GravityIngredientHandler:
    """Record the actual mass independently of the calculator."""

    def validate(self, action: Action) -> None:
        """Validate the action type."""
        if action["type"] != "gravity_ingredient":
            raise ValueError("Expected a gravity correction ingredient action")

    def offer(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        *,
        observed_at: datetime,
    ) -> Mapping[str, object] | None:
        """Offer eligible portions independently of the calculator."""
        brew = context["brew"]
        if "recipe_id" in brew:
            return None
        if not is_non_grain(brew):
            return {}
        options = {
            portion: label
            for portion, label in portion_labels(brew).items()
            if not _portion_pitched(brew, portion, observed_at)
        }
        return (
            {"portion_required": True, "portion_options": options} if options else None
        )

    def is_complete(self, action: Action, state: StageState, context: Batch) -> bool:
        """This optional operation can be repeated."""
        return False

    def execute(
        self,
        action: Action,
        state: StageState,
        context: Batch,
        payload: Mapping[str, object],
        *,
        parameters: Mapping[str, object],
        occurred_at: datetime,
    ) -> Mapping[str, object]:
        """Construct the actual ingredient journal entry."""
        portion = {}
        if parameters.get("portion_required"):
            portion["portion_id"] = require_portion(
                payload.get("portion_id"), parameters.get("portion_options")
            )
        if payload.keys() != {"name", "amount", *portion}:
            raise ValueError("Expected ingredient name and actual mass")
        return {
            "type": "gravity_ingredient_added",
            "name": transfer_name(payload["name"]),
            "amount": payload["amount"],
            **portion,
        }
