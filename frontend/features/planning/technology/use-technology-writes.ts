import { shallowRef, type Ref } from "vue";
import { useDelayedPending } from "../../../shared/components/use-delayed-pending";
import type { FormValues } from "../../../shared/forms/models.jsonschema";
import { callBreweryWS, wsErrorCode, type HomeAssistant } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { useBatchSession } from "../session/use-batch-session";
import { mashPhTarget } from "./mash-ph/use-mash-ph-editor";

type Batch = Commands["brewery/batches/get"]["result"];
type TechnologyGroup = "grain" | "mash_ph" | "cooling";
type TechnologyFailureGroup = TechnologyGroup | "volumes";
type TechnologyCommand = {
  [
    K in
      | "brewery/batches/patch_grain"
      | "brewery/batches/set_mash_ph_target"
      | "brewery/batches/patch_cooling"
  ]: { type: K } & Omit<Commands[K]["request"], "batch_id" | "expected_revision">;
}[
  | "brewery/batches/patch_grain"
  | "brewery/batches/set_mash_ph_target"
  | "brewery/batches/patch_cooling"];

type Marker = (batchId: string, state: "pending" | "confirmed" | "uncertain") => void;

// Validation, authorization and pre-write domain failures from the planning handler.
// Revision conflicts still require a fresh plan before another submission.
const definiteTechnologyRejections = new Set([
  "unauthorized",
  "invalid_format",
  "planning_unavailable",
  "batch_not_found",
  "batch_started",
  "recipe_not_found",
  "invalid_planning",
  "invalid_planning_field",
  "milling_selection_outdated",
]);
export const definiteWaterRejections = new Set([
  ...definiteTechnologyRejections,
  "planning_conflict",
  "unscalable_ingredient",
  "water_plan_outdated",
  "water_plan_unreachable",
  "salt_optimization_failed",
]);

export function useTechnologyWrites({
  batchId,
  session,
  hass,
  onlineContext,
  pending,
  marker,
  technologyReview,
  grainEdited,
  mashPhDraft,
  savedMashPh,
  resetGrain,
  resetCooling,
  resetMashPh,
  clearCoolingChanges,
  restorePrechiller,
  leaveAfterMissing,
}: {
  batchId?: string;
  session: ReturnType<typeof useBatchSession>;
  hass: Readonly<Ref<HomeAssistant | undefined>>;
  onlineContext: Readonly<Ref<boolean>>;
  pending: () => boolean;
  marker: () => Marker | undefined;
  technologyReview: () => boolean | undefined;
  grainEdited: Readonly<Ref<boolean>>;
  mashPhDraft: Ref<FormValues | undefined>;
  savedMashPh: Readonly<Ref<{ lower: number; upper: number } | undefined>>;
  resetGrain: () => void;
  resetCooling: () => void;
  resetMashPh: () => void;
  clearCoolingChanges: () => void;
  restorePrechiller: () => void;
  leaveAfterMissing: () => void;
}) {
  const { batch, running, reloadRequired, read, run } = session;
  const technologyIntents = shallowRef(new Map<TechnologyGroup, TechnologyCommand>());
  const technologyFlight = shallowRef<TechnologyGroup>();
  const technologySaving = useDelayedPending(
    () => !!technologyFlight.value && technologyFlight.value !== "grain",
  );
  const grainSaving = useDelayedPending(() => technologyFlight.value === "grain", 500);
  const technologyFailure = shallowRef<{ group: TechnologyFailureGroup; uncertain: boolean }>();

  const technologyBases = new WeakMap<TechnologyCommand, string>();

  function technologyBasis(group: TechnologyGroup, plan: Batch | undefined) {
    const values = plan?.batch.clarifications;
    switch (group) {
      case "grain":
        return JSON.stringify([
          plan?.recipe_revision,
          plan?.batch.recipe_scale ?? 1,
          values?.milling_indices,
          values?.grain_conditioning?.value,
        ]);
      case "mash_ph":
        return (
          JSON.stringify(
            values?.mash_ph_target ?? (plan?.edit_form && mashPhTarget(plan.edit_form.data)),
          ) ?? ""
        );
      case "cooling":
        return JSON.stringify([values?.chiller_type, values?.use_prechiller]);
    }
  }

  function setTechnologyIntent(group: TechnologyGroup, command: TechnologyCommand | undefined) {
    const next = new Map(technologyIntents.value);
    if (command) {
      technologyBases.set(command, technologyBasis(group, batch.value));
      next.set(group, command);
    } else next.delete(group);
    technologyIntents.value = next;
  }

  function discardTechnology(group: TechnologyGroup) {
    if (technologyFlight.value === group) return;
    setTechnologyIntent(group, undefined);
    if (technologyFailure.value?.group === group) technologyFailure.value = undefined;
    if (group === "grain") resetGrain();
    if (group === "mash_ph") resetMashPh();
    if (group === "cooling") resetCooling();
  }

  function technologyDelta(
    intent: TechnologyCommand,
    current: Batch,
  ): TechnologyCommand | undefined {
    const saved = current.batch.clarifications;
    switch (intent.type) {
      case "brewery/batches/patch_cooling": {
        const changes = { ...intent.changes };
        // Hiding the switch preserves its draft until the server confirms the chiller change.
        if (changes.chiller_type === "none") delete changes.use_prechiller;
        if (changes.chiller_type === (saved?.chiller_type ?? null)) delete changes.chiller_type;
        if (changes.use_prechiller === (saved?.use_prechiller ?? null))
          delete changes.use_prechiller;
        return Object.keys(changes).length ? { ...intent, changes } : undefined;
      }
      case "brewery/batches/patch_grain": {
        const changes = { ...intent.changes };
        if (JSON.stringify(changes.milling_indices) === JSON.stringify(saved?.milling_indices))
          delete changes.milling_indices;
        if (changes.grain_conditioning === (saved?.grain_conditioning?.value ?? null))
          delete changes.grain_conditioning;
        return Object.keys(changes).length ? { ...intent, changes } : undefined;
      }
      case "brewery/batches/set_mash_ph_target":
        return intent.mash_ph_target.lower === savedMashPh.value?.lower &&
          intent.mash_ph_target.upper === savedMashPh.value.upper
          ? undefined
          : intent;
    }
  }

  const reconcileTechnology = shallowRef<() => void>();
  async function flushTechnology() {
    const next = technologyIntents.value.entries().next().value;
    const current = batch.value;
    if (
      !next ||
      !current?.edit_form ||
      pending() ||
      running.value ||
      reloadRequired.value ||
      session.disposed ||
      !onlineContext.value ||
      !hass.value?.user ||
      technologyFailure.value ||
      reconcileTechnology.value ||
      technologyReview()
    )
      return;
    const [group, intent] = next;
    if (group === "grain" && grainEdited.value) return;
    if (
      intent.type === "brewery/batches/patch_grain" &&
      intent.expected_recipe_revision !== current.recipe_revision
    ) {
      technologyFailure.value = { group, uncertain: false };
      return;
    }
    const command = technologyDelta(intent, current);
    if (!command) {
      setTechnologyIntent(group, undefined);
      if (group === "mash_ph") mashPhDraft.value = undefined;
      if (group === "cooling") {
        clearCoolingChanges();
        restorePrechiller();
      }
      return;
    }
    const basis = technologyBasis(group, current);
    if (technologyBases.get(intent) !== basis) {
      technologyFailure.value = { group, uncertain: true };
      return;
    }
    await run(async (client) => {
      const epoch = session.connectionEpoch;
      const mark = marker();
      technologyFlight.value = group;
      mark?.(current.batch.id, "pending");
      const submittedPh = mashPhDraft.value;
      try {
        const confirmed = await callBreweryWS(client, {
          ...command,
          batch_id: current.batch.id,
          expected_revision: current.revision,
        }).catch((error: unknown) => {
          if (session.disposed) return;
          const code = wsErrorCode(error);
          const uncertain =
            epoch !== session.connectionEpoch ||
            typeof code !== "string" ||
            !definiteTechnologyRejections.has(code);
          mark?.(current.batch.id, uncertain ? "uncertain" : "confirmed");
          if (!uncertain && code === "batch_started") {
            setTechnologyIntent(group, undefined);
            reloadRequired.value = true;
            session.refreshWhenIdle();
            return;
          }
          technologyFailure.value = { group, uncertain };
          if (uncertain) reloadRequired.value = true;
          if (epoch === session.connectionEpoch && code === "batch_not_found") leaveAfterMissing();
        });
        if (!confirmed || session.disposed) return;
        // The ACK belongs to this runtime. Apply it only against a fresh snapshot
        // from the current attachment if the host or connection changed.
        reconcileTechnology.value = () => {
          reconcileTechnology.value = undefined;
          const latest = technologyIntents.value.get(group);
          const submittedIsLatest = latest === intent;
          if (submittedIsLatest) {
            setTechnologyIntent(group, undefined);
            if (group === "mash_ph" && mashPhDraft.value === submittedPh)
              mashPhDraft.value = undefined;
            if (group === "cooling") clearCoolingChanges();
          }
          if (
            batch.value?.revision !== confirmed.revision ||
            (batch.value?.recipe_revision !== current.recipe_revision &&
              technologyIntents.value.size > 0)
          ) {
            const queued = technologyIntents.value.keys().next().value;
            technologyFailure.value = queued ? { group: queued, uncertain: true } : undefined;
            mark?.(current.batch.id, queued ? "uncertain" : "confirmed");
            return;
          }
          mark?.(current.batch.id, "confirmed");
          if (technologyFailure.value?.group === group) technologyFailure.value = undefined;
          if (latest && latest !== intent && technologyBases.get(latest) === basis)
            technologyBases.set(latest, technologyBasis(group, batch.value));
          if (
            group === "cooling" &&
            (latest === intent ||
              (latest?.type === "brewery/batches/patch_cooling" &&
                latest.changes.use_prechiller === undefined))
          )
            restorePrechiller();
        };
        if (epoch !== session.connectionEpoch) return;
        try {
          await read(client, true);
        } catch {
          // The write already has an ACK. Retry only the read against the current host.
          if (!session.disposed) {
            technologyFailure.value = { group, uncertain: true };
            reloadRequired.value = true;
          }
          return;
        }
        if (!session.disposed && epoch === session.connectionEpoch) reconcileTechnology.value?.();
      } finally {
        if (!reconcileTechnology.value && (session.disposed || epoch !== session.connectionEpoch)) {
          mark?.(current.batch.id, "uncertain");
          if (!session.disposed) technologyFailure.value = { group, uncertain: true };
        }
        technologyFlight.value = undefined;
      }
    });
  }

  function retryTechnology() {
    const state = technologyFailure.value;
    if (!state && !technologyReview()) return;
    if (reconcileTechnology.value) {
      void run(session.refresh, true);
      return;
    }
    if (state && !state.uncertain) {
      technologyFailure.value = undefined;
      return;
    }
    void run(async (client) => {
      const epoch = session.connectionEpoch;
      await session.refresh(client);
      if (session.disposed || epoch !== session.connectionEpoch || reloadRequired.value) return;
      if (state?.group === "volumes") technologyFailure.value = undefined;
      else if (state) {
        const intent = technologyIntents.value.get(state.group);
        const current = batch.value;
        if (intent && current && technologyDelta(intent, current)) {
          technologyBases.set(intent, technologyBasis(state.group, current));
          technologyFailure.value = { group: state.group, uncertain: false };
        } else if (intent) discardTechnology(state.group);
        else technologyFailure.value = undefined;
      }
      if (batchId) marker()?.(batchId, "confirmed");
    }, true);
  }

  return {
    technologyIntents,
    technologyFlight,
    technologySaving,
    grainSaving,
    technologyFailure,
    reconcileTechnology,
    setTechnologyIntent,
    discardTechnology,
    flushTechnology,
    retryTechnology,
  };
}
