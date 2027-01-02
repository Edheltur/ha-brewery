import { watch, type Ref } from "vue";
import { callBreweryWS, type HomeAssistant } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";
import type { StartBrewDraft } from "./start-brew-draft";

type Batch = Commands["brewery/batches/get"]["result"];

export function useBatchStart({
  id,
  batch,
  entry,
  startDraft,
  pending,
  reloadRequired,
  canStart,
  clearDraft,
  run,
  writeContext,
  accept,
  openBrew,
}: {
  id?: string;
  batch: Readonly<Ref<Batch | undefined>>;
  entry: Ref<"date" | "volumes" | "start" | undefined>;
  startDraft: Ref<StartBrewDraft | undefined>;
  pending: Readonly<Ref<boolean>>;
  reloadRequired: Readonly<Ref<boolean>>;
  canStart: Readonly<Ref<boolean>>;
  clearDraft: () => void;
  run: (action: (client: HomeAssistant) => Promise<void>) => Promise<void>;
  writeContext: () => () => boolean;
  accept: (result: Batch, client: HomeAssistant) => void;
  openBrew: (batchId: string) => void;
}) {
  function openStart() {
    if (!canStart.value || pending.value || reloadRequired.value) return;
    const instruments = batch.value?.start_form?.data.instruments;
    if (!id) return;
    if (entry.value === "volumes") clearDraft();
    startDraft.value = {
      batchId: id,
      instruments: Array.isArray(instruments) ? [...new Set(instruments)] : [],
      expanded: [],
    };
    entry.value = "start";
  }

  function clearStart() {
    if (startDraft.value?.batchId === id) startDraft.value = undefined;
  }

  function invalidateStart() {
    clearStart();
    if (entry.value === "start") entry.value = undefined;
  }

  watch(
    entry,
    (next, previous) => {
      if (previous === "start" && next !== "start") clearStart();
    },
    { flush: "sync" },
  );

  watch([() => batch.value?.revision, () => batch.value?.recipe_revision], () => {
    if (startDraft.value?.useRecipeHops) {
      startDraft.value = { ...startDraft.value, useRecipeHops: false };
    }
  });

  function start(instruments: string[]) {
    const current = batch.value;
    const useRecipeHops = startDraft.value?.useRecipeHops === true;
    if (
      entry.value !== "start" ||
      !current ||
      current.recipe_revision === undefined ||
      reloadRequired.value ||
      !canStart.value ||
      (current.hop_plan_outdated && !useRecipeHops)
    )
      return;
    const expected_recipe_revision = current.recipe_revision;
    let startedId: string | undefined;
    void run(async (client) => {
      const currentContext = writeContext();
      const result = await callBreweryWS(client, {
        type: "brewery/batches/start",
        batch_id: current.batch.id,
        expected_revision: current.revision,
        expected_recipe_revision,
        instruments,
        ...(current.hop_plan_outdated && useRecipeHops ? { use_recipe_hops: true } : {}),
      });
      if (!currentContext()) return;
      accept(result, client);
      entry.value = undefined;
      startedId = result.batch.id;
    }).then(() => {
      if (startedId) openBrew(startedId);
    });
  }

  return { openStart, clearStart, invalidateStart, start };
}
