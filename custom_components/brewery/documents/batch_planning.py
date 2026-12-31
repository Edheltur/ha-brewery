"""Plan batches and pin their brew snapshots at start."""

# Relative imports work in both the source tree and release ZIP.
# ruff: noqa: TID252
from datetime import UTC, datetime
from enum import StrEnum
from functools import cached_property
from math import isfinite
from pathlib import Path
from typing import TYPE_CHECKING, Literal, NamedTuple
from uuid import uuid4

from ..domain.calculations.brew_context import (
    milling_options,
    validate_grain_preparation,
)
from ..domain.calculations.mineralization import (
    MineralizationPlan,
    calculate_mineralization_plan,
    salt_available,
)
from ..domain.calculations.recipe_scaling import (
    RecipeScalingError,
    scale_recipe,
    scale_total_water,
    scale_water_volumes,
    validate_scaled_water_volumes,
)
from ..domain.calculations.salt_optimization import suggest_mineralization
from ..domain.calculations.water_volumes import (
    extract_main_water_required,
    has_juice_base,
    liters,
    uses_total_water,
    water_volume_defaults,
)
from ..domain.efsm import InvalidProcess
from ..domain.efsm.journal import restore_stage
from ..domain.quantities import Volume
from ..domain.storage.sqlite import RevisionConflictError, StoredDocument
from ..domain.tempered_volumes import (
    REFERENCE_TEMPERATURE_C,
    TemperedVolume,
    with_temperature,
)
from .beerjson_import import require_yeast, validate_soda_recipe
from .catalog_projection import batch_summary
from .fingerprint import json_fingerprint
from .hop_packages import HopPackageNotFoundError, HopPackages
from .hop_plan import (
    HopPlanOutdatedError,
    HopPlanStatus,
    calculation_basis,
    hop_plan_basis,
    hop_plan_status,
    snapshot_package,
)
from .instruments import select_instruments
from .process_registry import ProcessSelectionError, select_process
from .recipe_catalog import RecipeCatalog, RecipeNotFoundError
from .recipe_water import recipe_targets_mg_l

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence
    from datetime import tzinfo

    from ..domain.calculations.recipe_scaling import WaterAnchor
    from ..domain.calculations.water_volumes import WaterVolumeDefaults
    from ..domain.storage.sqlite import DocumentStore
    from ..models.generated.batch import (
        Batch,
        CalculatedProfilesMgL,
        Clarifications,
        MashPhTarget,
        ProcessClarification,
        SaltAdditions,
        WaterPlan,
    )
    from ..models.generated.brew import PlannedBrew, StartedBrew
    from ..models.generated.hop_package import HopPackage
    from ..models.generated.hop_plan import HopPlan, HopPlanAddition, HopPlanRange
    from ..models.generated.process_selection import ProcessMode
    from ..models.generated.recipe import Recipe
    from ..models.generated.salts import SaltCatalog
    from .schema_loader import DocumentLoader

_BATCH = "batch"
_DATA = Path(__file__).resolve().parents[1] / "data"


def parse_planned_at(timestamp: str) -> datetime:
    """Parse saved planning timestamps while preserving their offset."""
    if timestamp.endswith("z"):
        timestamp = timestamp[:-1] + "Z"
    return datetime.fromisoformat(timestamp)


def juice_base_status(
    batch: Batch, recipe: Recipe, recipe_revision: int, main_l: float | None
) -> Literal["missing", "confirmation_required"] | None:
    """Identify what blocks a mead plan with an explicit zero main charge."""
    if recipe["beerjson"]["type"] != "mead" or main_l != 0:
        return None
    if not has_juice_base(recipe):
        return "missing"
    confirmation = batch.get("clarifications", {}).get("process")
    if not (
        confirmation
        and confirmation.get("liquid_base_confirmed")
        and confirmation["recipe_revision"] == recipe_revision
        and confirmation["recipe_id"] == recipe["id"]
    ):
        return "confirmation_required"
    return None


def default_mash_ph_target() -> MashPhTarget:
    """Return a fresh default for one planned batch."""
    return {"lower": 5.2, "upper": 5.6}


def _validate_mash_ph_target(target: MashPhTarget) -> None:
    if not 0 <= target["lower"] < target["upper"] <= 14:
        raise ValueError("Invalid mash pH range")


class BatchStartedError(ValueError):
    """The planned brew has already started."""


class MillingSelectionOutdatedError(ValueError):
    """The manual selection needs confirmation against the current recipe."""


def validate_milling_selection(recipe: Recipe, indices: list[int]) -> None:
    """Check that the chosen indices are eligible in this recipe."""
    eligible = {index for index, _, _ in milling_options(recipe)}
    if not eligible.issuperset(indices):
        raise MillingSelectionOutdatedError(
            "Milling indices must refer to eligible grain additions"
        )


class WaterPlanOutdatedError(ValueError):
    """The preview or accepted plan no longer matches its inputs."""


class ExtractMainWaterRequiredError(ValueError):
    """The available extract routes require a positive main water charge."""


class LiquidBaseRequiredError(ValueError):
    """The recipe needs a suitable liquid base when primary water is zero."""


class WaterVolumesRequiredError(ValueError):
    """All three water volumes must be supplied."""


class WaterPlanRequiredError(ValueError):
    """Water targets require an accepted mineralization plan."""


class WaterPlanStatus(StrEnum):
    """Readiness of water preparation for the batch."""

    VOLUMES_REQUIRED = "volumes_required"
    MANUAL = "manual"
    REQUIRED = "required"
    OUTDATED = "outdated"
    ACCEPTED = "accepted"


class DirectWaterCalculation(NamedTuple):
    """User-supplied doses by salt form, in grams per liter."""

    doses_g_l: Mapping[str, float]


class InverseWaterCalculation(NamedTuple):
    """Available salt forms in preference order."""

    preferred_forms: Sequence[str]


type WaterCalculation = DirectWaterCalculation | InverseWaterCalculation


class WaterPlanPreview(NamedTuple):
    """Rounded mineralization and token for confirming the displayed result."""

    mineralization: MineralizationPlan
    confirmation: str
    water_plan: WaterPlan


class WaterPlanAcceptance(NamedTuple):
    """The calculation and token returned for the reviewed draft."""

    calculation: WaterCalculation
    confirmation: str


class HopPlanPassportConflictError(ValueError):
    """The selected live passport changed before the plan could be saved."""

    def __init__(self, package_id: str) -> None:
        self.package_id = package_id
        super().__init__(package_id)


class HopPlanDraft(NamedTuple):
    """An internal candidate tied to the batch revision that produced it."""

    batch_id: str
    revision: int
    plan: HopPlan
    recipe_revision: int | None = None
    package_revisions: Mapping[str, int] | None = None
    original_recipe: Recipe | None = None


class ScalingPreview(NamedTuple):
    """The recipe basis and tentative values calculated without a write."""

    original: Recipe
    effective: Recipe
    recipe_revision: int
    scale: float
    volumes: tuple[float | None, float | None] | None


def _volumes(plan: WaterPlan) -> tuple[float, float, float]:
    try:
        mash = plan["mash_water_volume"]
        sparge = plan["sparge_water_volume"]
        reserve = plan["sparge_water_reserve_volume"]
    except KeyError as error:
        raise WaterVolumesRequiredError from error
    return (
        TemperedVolume(mash).liters_at(REFERENCE_TEMPERATURE_C) + 0.0,
        TemperedVolume(sparge).liters_at(REFERENCE_TEMPERATURE_C) + 0.0,
        TemperedVolume(reserve).liters_at(REFERENCE_TEMPERATURE_C) + 0.0,
    )


def _salt_additions(plan: MineralizationPlan) -> dict[str, SaltAdditions]:
    additions: dict[str, SaltAdditions] = {}
    if plan.mash is not None:
        for name, grams in plan.mash.masses_g.items():
            additions[name] = {"mash": {"value": grams, "unit": "g"}}
    if plan.sparge is not None:
        for name, grams in plan.sparge.masses_g.items():
            additions.setdefault(name, {})["sparge"] = {"value": grams, "unit": "g"}
    return additions


def _water_plan(mash: float, sparge: float, reserve: float) -> WaterPlan:
    return {
        "mash_water_volume": with_temperature(liters(mash), REFERENCE_TEMPERATURE_C),
        "sparge_water_volume": with_temperature(
            liters(sparge), REFERENCE_TEMPERATURE_C
        ),
        "sparge_water_reserve_volume": with_temperature(
            liters(reserve), REFERENCE_TEMPERATURE_C
        ),
    }


def _remove_inapplicable_prechiller(clarifications: Clarifications) -> None:
    if clarifications.get("chiller_type") == "none":
        clarifications.pop("use_prechiller", None)


def _validate_start_recipe(
    recipe: Recipe, volumes: tuple[float, float, float], instruments: Sequence[str]
) -> None:
    beerjson = recipe["beerjson"]
    if beerjson["type"] != "soda":
        require_yeast(beerjson, "$.beerjson")
        return
    validate_soda_recipe(beerjson, "$.beerjson")
    mash, sparge, reserve = volumes
    if (
        mash <= 0
        or sparge
        or (reserve and not beerjson["ingredients"]["fermentable_additions"])
    ):
        raise ValueError("Soda requires a positive water charge and no dilution charge")
    if instruments:
        raise ValueError("Density instruments are unavailable for mineral water")


class BatchPlanning:
    """Run planning commands on the worker-local document store."""

    def __init__(self, store: DocumentStore, loader: DocumentLoader) -> None:
        self._store = store
        self._loader = loader
        self._catalog = RecipeCatalog(store, loader)

    def defaults(self, recipe_id: str) -> WaterVolumeDefaults:
        """Read water suggestions for the current recipe."""
        return water_volume_defaults(self._recipe(recipe_id))

    def preview_scaling(
        self,
        recipe_id: str,
        anchor: WaterAnchor | None,
        volume: float | None,
        *,
        enabled: bool,
        restore: bool,
        expected_recipe_revision: int | None,
        water: tuple[float | None, float | None] = (None, None),
        batch_id: str | None = None,
        expected_revision: int | None = None,
    ) -> ScalingPreview:
        """Calculate linked volumes and ingredients from a consistent read."""
        with self._store.read_transaction():
            if batch_id is not None:
                if expected_revision is None:
                    raise ValueError("A batch preview requires a batch revision")
                _, brew = self._planned(batch_id, expected_revision)
                if brew["recipe_id"] != recipe_id:
                    raise ValueError("Batch refers to a different recipe")
            document = self._recipe_document(recipe_id, expected_recipe_revision)
        original = document.payload
        scale = 1.0
        volumes: tuple[float | None, float | None] | None = None
        if restore:
            original_volumes = water_volume_defaults(original)
            mash, sparge, _ = original_volumes
            if enabled:
                validate_scaled_water_volumes(
                    original,
                    1,
                    mash or 0,
                    sparge or 0,
                    original_volumes=original_volumes,
                )
            volumes = (mash, sparge)
        elif enabled and uses_total_water(original):
            mash, sparge = water
            if mash is None or sparge is None:
                raise RecipeScalingError("Scaling requires both planned water volumes")
            scale = scale_total_water(original, mash, sparge)
            volumes = (mash, sparge)
        elif enabled:
            if anchor is None or volume is None:
                raise RecipeScalingError("Scaling requires a water volume")
            mash, sparge, scale = scale_water_volumes(original, anchor, volume)
            volumes = (mash, sparge)
        effective = scale_recipe(original, scale) if enabled else original
        return ScalingPreview(original, effective, document.revision, scale, volumes)

    def create(
        self,
        recipe_id: str,
        planned_at: str,
        *,
        mash_water_volume: float,
        sparge_water_volume: float,
        sparge_water_reserve_volume: float,
        clarifications: Clarifications | None = None,
        expected_recipe_revision: int | None = None,
        recipe_scale: float | None = None,
        mineralization: WaterPlanAcceptance | None = None,
    ) -> StoredDocument[Batch]:
        """Schedule one brew and accept its reviewed water preparation together."""
        if clarifications is not None and "process" in clarifications:
            raise ProcessSelectionError("Confirm the process after creating the batch")
        batch_id = str(uuid4())
        batch = self._loader.batch_payload(
            {
                "id": batch_id,
                "brew": {
                    "recipe_id": recipe_id,
                    "planned_at": planned_at,
                    "journal": [],
                },
                "clarifications": {
                    "mash_ph_target": default_mash_ph_target(),
                    **(clarifications or {}),
                },
                "water_plan": _water_plan(
                    mash_water_volume, sparge_water_volume, sparge_water_reserve_volume
                ),
            }
        )
        _validate_mash_ph_target(batch["clarifications"]["mash_ph_target"])
        _remove_inapplicable_prechiller(batch["clarifications"])
        with self._store.transaction():
            requires_recipe_revision = recipe_scale is not None or (
                clarifications is not None and "milling_indices" in clarifications
            )
            if requires_recipe_revision and expected_recipe_revision is None:
                raise ValueError(
                    "Scaling or milling selection requires a recipe revision"
                )
            current = self._current_recipe(recipe_id, expected_recipe_revision)
            original_volumes = water_volume_defaults(current)
            if uses_total_water(current):
                batch["clarifications"].pop("mash_ph_target", None)
            if clarifications is not None and "milling_indices" in clarifications:
                validate_milling_selection(current, clarifications["milling_indices"])
            if recipe_scale is not None:
                validate_scaled_water_volumes(
                    current,
                    recipe_scale,
                    mash_water_volume,
                    sparge_water_volume,
                    original_volumes=original_volumes,
                )
                scale_recipe(current, recipe_scale)
                batch["recipe_scale"] = recipe_scale
            if mineralization is not None:
                self._accept_water(
                    batch["water_plan"], current, mineralization, draft_id=None
                )
                batch = self._loader.batch_payload(batch)
            self._store.insert(_BATCH, batch_id, batch, summary=batch_summary(batch))
        return StoredDocument(batch, revision=1)

    def milling_recipe(
        self, recipe_id: str, expected_recipe_revision: int, scale: float
    ) -> Recipe:
        """Read the exact recipe revision and apply the draft scale."""
        recipe = self._current_recipe(recipe_id, expected_recipe_revision)
        return scale_recipe(recipe, scale) if scale != 1 else recipe

    def update_milling(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        expected_recipe_revision: int,
        indices: list[int],
        conditioning: float | None,
    ) -> StoredDocument[Batch]:
        """Confirm the selection and conditioning together on a planned batch."""
        return self.patch_milling(
            batch_id,
            expected_revision=expected_revision,
            expected_recipe_revision=expected_recipe_revision,
            indices=indices,
            conditioning_changed=True,
            conditioning=conditioning,
        )

    def patch_milling(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        expected_recipe_revision: int,
        indices: list[int] | None,
        conditioning_changed: bool,
        conditioning: float | None,
    ) -> StoredDocument[Batch]:
        """Apply the supplied milling fields to the current plan."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            recipe = self._current_recipe(brew["recipe_id"], expected_recipe_revision)
            clarifications = batch.setdefault("clarifications", {})
            validate_milling_selection(
                recipe,
                indices
                if indices is not None
                else clarifications.get("milling_indices", []),
            )
            if indices is not None:
                clarifications["milling_indices"] = indices
                clarifications.pop("milling_selection_outdated", None)
            if conditioning_changed:
                if conditioning is None:
                    clarifications.pop("grain_conditioning", None)
                else:
                    clarifications["grain_conditioning"] = {
                        "unit": "%",
                        "value": conditioning,
                    }
            return self._update(batch, expected_revision)

    def update_cooling(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        cooling: Clarifications,
    ) -> StoredDocument[Batch]:
        """Replace only the cooling choices on a planned batch."""
        return self.patch_cooling(
            batch_id,
            expected_revision=expected_revision,
            clear_type="chiller_type" not in cooling,
            clear_prechiller="use_prechiller" not in cooling,
            cooling=cooling,
        )

    def patch_cooling(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        clear_type: bool,
        clear_prechiller: bool,
        cooling: Clarifications,
    ) -> StoredDocument[Batch]:
        """Apply the supplied cooling fields to the current plan."""
        with self._store.transaction():
            batch, _ = self._planned(batch_id, expected_revision)
            clarifications = batch.setdefault("clarifications", {})
            if clear_type:
                clarifications.pop("chiller_type", None)
            if clear_prechiller:
                clarifications.pop("use_prechiller", None)
            if "chiller_type" in cooling:
                clarifications["chiller_type"] = cooling["chiller_type"]
            if "use_prechiller" in cooling:
                clarifications["use_prechiller"] = cooling["use_prechiller"]
            _remove_inapplicable_prechiller(clarifications)
            return self._update(batch, expected_revision)

    def update_mash_ph_target(
        self, batch_id: str, *, expected_revision: int, target: MashPhTarget
    ) -> StoredDocument[Batch]:
        """Replace only the target on a planned batch."""
        with self._store.transaction():
            batch, _ = self._planned(batch_id, expected_revision)
            _validate_mash_ph_target(target)
            batch.setdefault("clarifications", {})["mash_ph_target"] = target
            return self._update(batch, expected_revision)

    def read(self, batch_id: str) -> StoredDocument[Batch] | None:
        """Read the stored batch and its revision."""
        document = self._store.read(_BATCH, batch_id)
        if document is None:
            return None
        return StoredDocument(
            self._loader.batch_payload(document.payload), document.revision
        )

    def list(self) -> list[Batch]:
        """Read and validate the stored batches."""
        return [
            self._loader.batch_payload(document.payload)
            for document in self._store.list_documents(_BATCH)
        ]

    def read_hop_plan(
        self, batch_id: str
    ) -> tuple[StoredDocument[Batch], HopPlanStatus] | None:
        """Read the saved plan and current status from one consistent view."""
        with self._store.read_transaction():
            document = self.read(batch_id)
            if document is None:
                return None
            batch = document.payload
            if "hop_plan" not in batch:
                return document, HopPlanStatus.ABSENT
            if "recipe" in batch["brew"]:
                return document, HopPlanStatus.HISTORICAL
            return document, hop_plan_status(batch, self.original_recipe(batch))

    def draft_hop_plan(
        self,
        batch_id: str,
        additions: Sequence[HopPlanAddition],
        *,
        expected_revision: int,
        expected_recipe_revision: int | None = None,
        package_revisions: Mapping[str, int] | None = None,
        time_zone: tzinfo | None = None,
    ) -> HopPlanDraft:
        """Prepare explicitly assigned doses, preserving any already pinned package."""
        with self._store.read_transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            recipe = self._current_recipe(brew["recipe_id"], expected_recipe_revision)
            plan: HopPlan = {
                "basis": hop_plan_basis(batch, recipe),
                "packages": {},
                "additions": list(additions),
                "unavailable_reason": "manual_plan",
            }
            if "ibu_estimate" in recipe["beerjson"]:
                plan["author_ibu"] = recipe["beerjson"]["ibu_estimate"]
            saved = batch.get("hop_plan")
            pinned = saved["packages"] if saved is not None else {}
            planned_at = parse_planned_at(brew["planned_at"])
            evaluated_on = (
                planned_at.astimezone(time_zone)
                if time_zone is not None
                else planned_at
            ).date()
            packages = HopPackages(self._store, self._loader)
            checked_revisions: dict[str, int] = {}
            for package_id in dict.fromkeys(
                item["package_id"] for item in additions if "package_id" in item
            ):
                if package_id in pinned:
                    if (
                        package_revisions is not None
                        and package_id in package_revisions
                    ):
                        raise HopPlanPassportConflictError(package_id)
                    snapshot = pinned[package_id]
                    if snapshot["evaluated_on"] != evaluated_on.isoformat():
                        snapshot = snapshot_package(snapshot["passport"], evaluated_on)
                else:
                    package = self._hop_plan_passport(
                        packages,
                        package_id,
                        package_revisions.get(package_id, 0)
                        if package_revisions is not None
                        else None,
                    )
                    checked_revisions[package_id] = package.revision
                    snapshot = snapshot_package(package.payload, evaluated_on)
                plan["packages"][package_id] = snapshot
            if package_revisions is not None:
                for item in additions:
                    if "package_id" in item:
                        package_id = item["package_id"]
                        name = plan["packages"][package_id]["passport"]["facts"]["name"]
                        if item["variety"] != name.strip():
                            raise HopPlanPassportConflictError(package_id)
            batch["hop_plan"] = plan
            validated = self._loader.batch_payload(batch)["hop_plan"]
            return HopPlanDraft(
                batch_id,
                expected_revision,
                validated,
                expected_recipe_revision,
                checked_revisions,
                recipe,
            )

    @staticmethod
    def _hop_plan_passport(
        packages: HopPackages, package_id: str, expected_revision: int | None
    ) -> StoredDocument[HopPackage]:
        try:
            passport = packages.get(package_id)
        except HopPackageNotFoundError as error:
            raise HopPlanPassportConflictError(package_id) from error
        if expected_revision is not None and passport.revision != expected_revision:
            raise HopPlanPassportConflictError(package_id)
        return passport

    def _checked_hop_plan_batch(self, draft: HopPlanDraft) -> Batch:
        batch, brew = self._planned(draft.batch_id, draft.revision)
        recipe = self._current_recipe(brew["recipe_id"], draft.recipe_revision)
        packages = HopPackages(self._store, self._loader)
        for package_id, revision in (draft.package_revisions or {}).items():
            self._hop_plan_passport(packages, package_id, revision)
        if calculation_basis(draft.plan["basis"]) != hop_plan_basis(batch, recipe):
            raise HopPlanOutdatedError(draft.batch_id)
        return batch

    def check_hop_plan_draft(self, draft: HopPlanDraft) -> None:
        """Check the batch, basis and live passport revisions without writing."""
        with self._store.read_transaction():
            self._checked_hop_plan_batch(draft)

    def accept_hop_plan(
        self,
        draft: HopPlanDraft,
        *,
        confirm: Callable[
            [HopPlanDraft], tuple[float, str, float | None, HopPlanRange | None] | None
        ]
        | None = None,
    ) -> StoredDocument[Batch]:
        """Store an internal draft using CAS and the reviewed recipe basis."""
        with self._store.transaction():
            batch = self._checked_hop_plan_batch(draft)
            if (
                "forecast" in draft.plan
                or "target_ibu" in draft.plan
                or draft.plan.get("unavailable_reason") != "manual_plan"
            ):
                raise ValueError(
                    "Only manual hop plans with an explicit reason can be accepted"
                )
            plan = draft.plan.copy()
            if confirm is not None and (forecast := confirm(draft)) is not None:
                ibu, model, target, scenario_range = forecast
                plan.pop("unavailable_reason", None)
                plan["forecast"] = {
                    "baseline_ibu": ibu,
                    "model_version": model,
                    "input_basis": json_fingerprint(draft.plan),
                }
                if scenario_range is not None:
                    plan["forecast"]["range"] = scenario_range
                if target is not None:
                    plan["target_ibu"] = target
            batch["hop_plan"] = plan
            return self._update(batch, draft.revision)

    def recipe(self, batch: Batch) -> Recipe:
        """Resolve the current recipe before start and the snapshot afterward."""
        brew = batch["brew"]
        if "recipe" in brew:
            return brew["recipe"]
        return self.effective_recipe(batch, self._recipe(brew["recipe_id"]))

    @staticmethod
    def effective_recipe(batch: Batch, original: Recipe) -> Recipe:
        """Apply the planned scale to the catalog recipe already read for this batch."""
        scale = batch.get("recipe_scale", 1)
        return original if scale == 1 else scale_recipe(original, scale)

    def original_recipe(self, batch: Batch) -> Recipe:
        """Read the catalog basis for planning or the fixed snapshot after start."""
        brew = batch["brew"]
        return (
            self._recipe(brew["recipe_id"]) if "recipe_id" in brew else brew["recipe"]
        )

    def reschedule(
        self, batch_id: str, planned_at: str, *, expected_revision: int
    ) -> StoredDocument[Batch]:
        """Move the planned brew while preserving preparation."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            brew["planned_at"] = planned_at
            return self._update(batch, expected_revision)

    def update_water_volumes(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        mash_water_volume: float,
        sparge_water_volume: float,
        sparge_water_reserve_volume: float,
        expected_recipe_revision: int | None = None,
        recipe_scale: float | None = None,
        mineralization: WaterPlanAcceptance | None = None,
        clear_mineralization: bool = False,
        expected_kettle_residual_volume: float | None = None,
        clear_kettle_residual: bool = False,
    ) -> StoredDocument[Batch]:
        """Save volumes, scale and reviewed preparation in a single update."""
        plan = _water_plan(
            mash_water_volume, sparge_water_volume, sparge_water_reserve_volume
        )
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            if recipe_scale is not None and expected_recipe_revision is None:
                raise ValueError("Scaling requires a recipe revision")
            original = self._current_recipe(brew["recipe_id"], expected_recipe_revision)
            previous = batch.get("water_plan", {})
            water_changed = any(
                previous.get(field) != value for field, value in plan.items()
            )
            keep_scale = (
                recipe_scale is not None
                and recipe_scale == batch.get("recipe_scale")
                and (
                    expected_kettle_residual_volume is not None or clear_kettle_residual
                )
                and mineralization is None
                and not clear_mineralization
                and not water_changed
            )
            if recipe_scale is not None and not keep_scale:
                validate_scaled_water_volumes(
                    original, recipe_scale, mash_water_volume, sparge_water_volume
                )
                scale_recipe(original, recipe_scale)
                batch["recipe_scale"] = recipe_scale
            if recipe_scale is None:
                batch.pop("recipe_scale", None)
            if mineralization is not None:
                self._accept_water(plan, original, mineralization, draft_id=batch_id)
                batch["water_plan"] = plan
            elif clear_mineralization or water_changed:
                batch["water_plan"] = plan
            if expected_kettle_residual_volume is not None:
                if (
                    not isfinite(expected_kettle_residual_volume)
                    or expected_kettle_residual_volume < 0
                ):
                    raise ValueError(
                        "Expected kettle residual must be finite and nonnegative"
                    )
                batch.setdefault("clarifications", {})[
                    "expected_kettle_residual_volume"
                ] = {
                    "volume": {"value": expected_kettle_residual_volume, "unit": "l"},
                    "temperature": {"value": 20, "unit": "C"},
                }
            elif clear_kettle_residual:
                batch.get("clarifications", {}).pop(
                    "expected_kettle_residual_volume", None
                )
            return self._update(batch, expected_revision)

    def confirm_process(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        expected_recipe_revision: int,
        mode: ProcessMode,
        duration_seconds: int | None = None,
        temperature_c: float | None = None,
        liquid_base_confirmed: bool = False,
    ) -> StoredDocument[Batch]:
        """Confirm a technology for the exact planned recipe and batch revisions."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            recipe = self._current_recipe(brew["recipe_id"], expected_recipe_revision)
            confirmed: ProcessClarification = {
                "mode": mode,
                "recipe_id": recipe["id"],
                "recipe_revision": expected_recipe_revision,
            }
            if duration_seconds is not None:
                confirmed["duration_seconds"] = duration_seconds
            if temperature_c is not None:
                confirmed["temperature_c"] = temperature_c
            if liquid_base_confirmed:
                if mode == "all_grain" or not has_juice_base(recipe):
                    raise LiquidBaseRequiredError(batch_id)
                confirmed["liquid_base_confirmed"] = True
            selected = select_process(
                self._loader, recipe, expected_recipe_revision, confirmed
            )
            if selected.selection["status"] not in {"ready", "unavailable"}:
                raise ProcessSelectionError(selected.selection["status"])
            batch.setdefault("clarifications", {})["process"] = confirmed
            return self._update(batch, expected_revision)

    def start(
        self,
        batch_id: str,
        *,
        expected_revision: int,
        expected_recipe_revision: int,
        instruments: Sequence[str] = (),
        use_recipe_hops: bool = False,
    ) -> StoredDocument[Batch]:
        """Start the brew using the exact batch and recipe revisions reviewed."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            original = self._current_recipe(brew["recipe_id"], expected_recipe_revision)
            selected = select_process(
                self._loader,
                original,
                expected_recipe_revision,
                batch.get("clarifications", {}).get("process"),
            )
            if (process := selected.process) is None:
                raise ProcessSelectionError(selected.selection["status"])
            hop_status = hop_plan_status(batch, original)
            stale_hops = hop_status in {HopPlanStatus.RECONFIRM, HopPlanStatus.REASSIGN}
            if stale_hops and not use_recipe_hops:
                raise HopPlanOutdatedError(batch_id)
            if use_recipe_hops and not stale_hops:
                raise ValueError("Recipe hop fallback requires an outdated hop plan")
            batch["hop_plan_at_start"] = (
                "plan" if hop_status is HopPlanStatus.CURRENT else "recipe"
            )
            original_volumes = water_volume_defaults(original)
            plan = batch.get("water_plan", {})
            volumes = _volumes(plan)
            scale = batch.get("recipe_scale", 1)
            recipe = original
            total_water = uses_total_water(original)
            if extract_main_water_required(original, volumes[0]):
                raise ExtractMainWaterRequiredError(batch_id)
            if juice_base_status(batch, original, expected_recipe_revision, volumes[0]):
                raise LiquidBaseRequiredError(batch_id)
            if scale != 1 or (total_water and "recipe_scale" in batch):
                validate_scaled_water_volumes(
                    original,
                    scale,
                    volumes[0],
                    volumes[1],
                    original_volumes=original_volumes,
                )
                recipe = scale_recipe(original, scale)
            _validate_start_recipe(recipe, volumes, instruments)
            status = self._water_plan_status(recipe, plan, volumes)
            if total_water and not any(volumes):
                batch["water_plan"] = _water_plan(*volumes)
            if status is WaterPlanStatus.REQUIRED:
                raise WaterPlanRequiredError(batch_id)
            if status is WaterPlanStatus.OUTDATED:
                if recipe_targets_mg_l(recipe):
                    raise WaterPlanOutdatedError(batch_id)
                batch["water_plan"] = _water_plan(*volumes)

            clarifications = batch.get("clarifications", {})
            validate_milling_selection(
                recipe, clarifications.get("milling_indices", [])
            )

            validate_grain_preparation(recipe)

            if process["initial_stage"] not in {
                stage["name"] for stage in process["stages"]
            }:
                raise InvalidProcess(
                    f"Unknown initial stage {process['initial_stage']!r}"
                )
            started: StartedBrew = {
                "planned_at": brew["planned_at"],
                "started_at": datetime.now(UTC).isoformat(),
                "recipe": recipe,
                "process": process,
                "journal": [],
                "instruments": select_instruments(
                    self._loader,
                    instruments,
                    is_mead=recipe["beerjson"]["type"] == "mead",
                ),
            }
            if not total_water:
                target = batch.setdefault("clarifications", {}).setdefault(
                    "mash_ph_target", default_mash_ph_target()
                )
                _validate_mash_ph_target(target)
            batch["recipe_scale"] = scale
            batch["brew"] = started
            return self._update(batch, expected_revision)

    def checked_effective_recipe(
        self,
        batch: Batch,
        original: Recipe,
        *,
        original_volumes: WaterVolumeDefaults | None = None,
    ) -> Recipe | None:
        """Return the effective recipe, or None when the scale needs reconfirmation."""
        scale = batch.get("recipe_scale", 1)
        if scale == 1 and (
            not uses_total_water(original) or "recipe_scale" not in batch
        ):
            return original
        try:
            mash, sparge, _ = _volumes(batch.get("water_plan", {}))
            validate_scaled_water_volumes(
                original, scale, mash, sparge, original_volumes=original_volumes
            )
            scaled = scale_recipe(original, scale)
            return scaled if scale != 1 else original
        except ValueError, OverflowError:
            return None

    def water_plan_status(
        self, batch: Batch, *, original: Recipe | None = None
    ) -> WaterPlanStatus:
        """Evaluate readiness using the live recipe or the brew's snapshot."""
        plan = batch.get("water_plan", {})
        if "recipe" in batch["brew"]:
            return (
                WaterPlanStatus.ACCEPTED
                if "salt_additions" in plan
                else WaterPlanStatus.MANUAL
            )
        try:
            volumes = _volumes(plan)
        except WaterVolumesRequiredError:
            return WaterPlanStatus.VOLUMES_REQUIRED
        if original is None:
            original = self.original_recipe(batch)
        return self._water_plan_status(original, plan, volumes)

    def calculated_water_profiles(
        self, batch: Batch, *, original: Recipe | None = None
    ) -> CalculatedProfilesMgL | None:
        """Read the current or pinned profiles for recipe export."""
        plan = batch.get("water_plan", {})
        profiles = plan.get("calculated_profiles_mg_l")
        if (
            profiles is None
            or self.water_plan_status(batch, original=original)
            != WaterPlanStatus.ACCEPTED
        ):
            return None
        return profiles

    def _water_plan_status(
        self,
        recipe: Recipe,
        plan: WaterPlan,
        volumes: tuple[float, float, float],
    ) -> WaterPlanStatus:
        if uses_total_water(recipe) and not any(volumes):
            return WaterPlanStatus.MANUAL
        if "salt_additions" not in plan:
            return (
                WaterPlanStatus.REQUIRED
                if recipe_targets_mg_l(recipe)
                else WaterPlanStatus.MANUAL
            )
        if plan.get("salt_additions_basis") == self._salt_basis(recipe, volumes):
            return WaterPlanStatus.ACCEPTED
        return WaterPlanStatus.OUTDATED

    def _salt_basis(self, recipe: Recipe, volumes: tuple[float, float, float]) -> str:
        targets = recipe_targets_mg_l(recipe)
        forms = {
            salt["name"]: (salt["base_salt_name"], ions["values"])
            for salt in self._salt_catalog["salts"]
            if (ions := salt["ions"]) is not None
            and salt_available(salt["name"], targets)
        }
        return json_fingerprint((recipe["id"], volumes, targets, forms))

    def preview_draft_water_plan(
        self,
        recipe_id: str,
        volumes: tuple[float, float, float],
        calculation: WaterCalculation,
        *,
        expected_recipe_revision: int,
        batch_id: str | None = None,
        expected_revision: int | None = None,
    ) -> WaterPlanPreview:
        """Calculate using tentative volumes, before the batch is written."""
        with self._store.read_transaction():
            if (batch_id is None) != (expected_revision is None):
                raise ValueError("A batch preview requires both batch ID and revision")
            if batch_id is not None and expected_revision is not None:
                _, brew = self._planned(batch_id, expected_revision)
                if brew["recipe_id"] != recipe_id:
                    raise ValueError("Batch refers to a different recipe")
            recipe = self._current_recipe(recipe_id, expected_recipe_revision)
        plan = _water_plan(*volumes)
        return self._calculate_water_plan(plan, recipe, batch_id, calculation)

    def preview_water_plan(
        self, batch_id: str, calculation: WaterCalculation, *, expected_revision: int
    ) -> WaterPlanPreview:
        """Calculate a preview from a consistent view of the planned batch."""
        with self._store.read_transaction():
            batch, _ = self._planned(batch_id, expected_revision)
            recipe = self.original_recipe(batch)
        return self._calculate_water_plan(
            batch.get("water_plan", {}),
            recipe,
            batch_id,
            calculation,
        )

    def accept_water_plan(
        self,
        batch_id: str,
        calculation: WaterCalculation,
        *,
        confirmation: str,
        expected_revision: int,
    ) -> StoredDocument[Batch]:
        """Accept exactly the previewed rounded masses if its inputs still match."""
        with self._store.transaction():
            batch, _ = self._planned(batch_id, expected_revision)
            self._accept_water(
                batch.get("water_plan", {}),
                self.original_recipe(batch),
                WaterPlanAcceptance(calculation, confirmation),
                draft_id=batch_id,
            )
            return self._update(batch, expected_revision)

    def _accept_water(
        self,
        plan: WaterPlan,
        recipe: Recipe,
        acceptance: WaterPlanAcceptance,
        *,
        draft_id: str | None,
    ) -> None:
        preview = self._calculate_water_plan(
            plan,
            recipe,
            draft_id,
            acceptance.calculation,
            confirmation=acceptance.confirmation,
        )
        plan.update(preview.water_plan)

    @cached_property
    def _salt_catalog(self) -> SaltCatalog:
        return self._loader.salts((_DATA / "salts.json").read_text(encoding="utf-8"))

    def _calculate_water_plan(
        self,
        plan: WaterPlan,
        recipe: Recipe,
        draft_id: str | None,
        calculation: WaterCalculation,
        *,
        confirmation: str | None = None,
    ) -> WaterPlanPreview:
        volumes = _volumes(plan)
        basis = self._salt_basis(recipe, volumes)
        inputs = json_fingerprint((basis, draft_id, calculation))
        if confirmation is not None and confirmation.partition(".")[0] != inputs:
            raise WaterPlanOutdatedError(draft_id or recipe["id"])
        mash, sparge, reserve = volumes
        targets = recipe_targets_mg_l(recipe)
        mash_volume = Volume(liters(mash))
        sparge_volume = Volume(liters(sparge))
        reserve_volume = Volume(liters(reserve))
        if isinstance(calculation, DirectWaterCalculation):
            mineralization = calculate_mineralization_plan(
                mash_volume,
                sparge_volume,
                calculation.doses_g_l,
                self._salt_catalog,
                targets,
                sparge_reserve_volume=reserve_volume,
            )
        else:
            mineralization = suggest_mineralization(
                mash_volume,
                sparge_volume,
                targets,
                calculation.preferred_forms,
                self._salt_catalog,
                sparge_reserve_volume=reserve_volume,
            )
        token = f"{inputs}.{json_fingerprint(mineralization)}"
        if confirmation is not None and confirmation != token:
            raise WaterPlanOutdatedError(draft_id or recipe["id"])
        profiles: CalculatedProfilesMgL = {}
        if mineralization.mash is not None:
            profiles["mash"] = mineralization.mash.concentrations_mg_l
        if mineralization.sparge is not None:
            profiles["sparge"] = mineralization.sparge.concentrations_mg_l
        reviewed: WaterPlan = {
            **plan,
            "salt_additions": _salt_additions(mineralization),
            "calculated_profiles_mg_l": profiles,
            "salt_additions_basis": basis,
        }
        return WaterPlanPreview(mineralization, token, reviewed)

    def change_recipe(
        self, batch_id: str, recipe_id: str, *, expected_revision: int
    ) -> StoredDocument[Batch]:
        """Relink a planned brew to another eligible recipe."""
        with self._store.transaction():
            batch, brew = self._planned(batch_id, expected_revision)
            self.defaults(recipe_id)
            if brew["recipe_id"] != recipe_id:
                brew["recipe_id"] = recipe_id
                if "water_plan" in batch:
                    batch["water_plan"].pop("salt_additions", None)
                    batch["water_plan"].pop("salt_additions_basis", None)
                    batch["water_plan"].pop("calculated_profiles_mg_l", None)
                if "clarifications" in batch:
                    clarifications = batch["clarifications"]
                    clarifications.pop("process", None)
                    if "milling_indices" in clarifications:
                        del clarifications["milling_indices"]
                        clarifications["milling_selection_outdated"] = True
            return self._update(batch, expected_revision)

    def delete(self, batch_id: str, *, expected_revision: int) -> None:
        """Remove a planned, cancelled or completed batch at the reviewed revision."""
        with self._store.transaction():
            brew = self._at_revision(batch_id, expected_revision)["brew"]
            if "recipe_id" not in brew and restore_stage(brew).stage not in {
                "cancelled",
                "completed",
            }:
                raise BatchStartedError(batch_id)
            self._store.delete(_BATCH, batch_id, expected_revision=expected_revision)

    def _recipe(self, recipe_id: str) -> Recipe:
        return self._current_recipe(recipe_id, None)

    def _current_recipe(self, recipe_id: str, expected_revision: int | None) -> Recipe:
        return self._recipe_document(recipe_id, expected_revision).payload

    def _recipe_document(
        self, recipe_id: str, expected_revision: int | None
    ) -> StoredDocument[Recipe]:
        document = self._catalog.read(recipe_id)
        if document is None:
            raise RecipeNotFoundError(recipe_id)
        if expected_revision is not None and document.revision != expected_revision:
            raise RevisionConflictError(
                expected_revision,
                StoredDocument(dict(document.payload), document.revision),
            )
        return document

    def _planned(
        self, batch_id: str, expected_revision: int
    ) -> tuple[Batch, PlannedBrew]:
        batch = self._at_revision(batch_id, expected_revision)
        brew = batch["brew"]
        if "recipe_id" not in brew:
            raise BatchStartedError(batch_id)
        return batch, brew

    def _at_revision(self, batch_id: str, expected_revision: int) -> Batch:
        current = self._store.read(_BATCH, batch_id)
        if current is None or current.revision != expected_revision:
            raise RevisionConflictError(expected_revision, current)
        return self._loader.batch_payload(current.payload)

    def _update(self, batch: Batch, expected_revision: int) -> StoredDocument[Batch]:
        batch = self._loader.batch_payload(batch)
        revision = self._store.replace(
            _BATCH,
            batch["id"],
            batch,
            summary=batch_summary(batch),
            expected_revision=expected_revision,
        )
        return StoredDocument(batch, revision)
