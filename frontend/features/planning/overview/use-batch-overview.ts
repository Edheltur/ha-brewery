import { computed, nextTick, ref, shallowRef, useTemplateRef } from "vue";
import {
  useRecipeScreenUi,
  type CatalogFailure,
} from "../../../shared/components/recipe-screen-ui";
import { formatDateTime } from "../../../shared/formatting/date-time-format";
import { actionFocusAvailable, restoreDeletionFocus } from "../../../shared/ha/ha-confirm-deletion";
import { breweryWsError, callBreweryWS } from "../../../websocket/home-assistant";
import { useDeletion } from "../../catalog/use-deletion";
import type { CardDeletion } from "../../catalog/write-operations";
import { isFermentationAnchor, hasFermentation } from "../../fermentation/fermentation-data";
import type RecipeExportActions from "../../recipe/recipe-export-actions.vue";
import type { BatchTab } from "../batch-tabs";
import type { useBatchSession } from "../session/use-batch-session";
import { batchDate, isTerminalStage } from "./batch-calendar";
import type BatchPreparation from "./batch-preparation.vue";

export type ExportLease = (batchId: string) => {
  current: () => boolean;
  release: () => void;
  reportFailure: (failure: CatalogFailure) => void;
};

export function useBatchOverview({
  session,
  id,
  deletion,
  exportLease,
  pending,
  busy,
  tab,
  editDate,
  catalog,
  openJournal,
  openReport,
}: {
  session: ReturnType<typeof useBatchSession>;
  id?: string;
  deletion: CardDeletion;
  exportLease?: ExportLease;
  pending: () => boolean;
  busy: () => boolean;
  tab: () => BatchTab;
  editDate: () => void;
  catalog: (uncertain?: boolean) => void;
  openJournal: (id: string) => void;
  openReport: (id: string) => void;
}) {
  const { hass, i18n } = useRecipeScreenUi();
  const { batch, running, reloadRequired, read, run, failure } = session;
  const preparationPending = ref(false);
  const preparationPlan = computed(() => {
    const plan = batch.value;
    return plan?.recipe_revision !== undefined && plan.preparation_tasks?.length
      ? {
          revision: plan.revision,
          recipeRevision: plan.recipe_revision,
          suggestions: plan.preparation_tasks,
        }
      : undefined;
  });
  const mountedPreparationPlan = computed<NonNullable<typeof preparationPlan.value> | undefined>(
    (previous) => preparationPlan.value ?? (preparationPending.value ? previous : undefined),
  );

  const preparation = useTemplateRef<InstanceType<typeof BatchPreparation>>("preparation");
  function reloadPreparation() {
    void run(async (client) => {
      await read(client, true);
      if (!session.disposed && !reloadRequired.value) preparation.value?.clearStale();
    });
  }
  const exporter = shallowRef<InstanceType<typeof RecipeExportActions>>();
  function setExporter(element: InstanceType<typeof RecipeExportActions> | null) {
    exporter.value = element ?? undefined;
  }
  const exportPending = computed(() => Boolean(exporter.value?.downloading));
  const menuDisabled = computed(
    () =>
      pending() ||
      confirming.value ||
      reloadRequired.value ||
      Boolean(exporter.value?.pending && !exportPending.value),
  );
  const brew = computed(() => batch.value?.batch.brew);
  const terminal = computed(() => {
    const current = batch.value?.batch.brew;
    if (!current || !("recipe" in current)) return undefined;
    const last = current.journal?.findLast((entry) => entry.type === "transition");
    return last?.type === "transition" && isTerminalStage(last.to) ? last : undefined;
  });
  const batchState = computed(() => {
    if (batch.value?.completed_brew) return "completed";
    if (terminal.value?.to === "cancelled") return "cancelled";
    return brew.value && "recipe" in brew.value ? "active" : "planned";
  });
  const exportStart = computed(() => {
    const current = brew.value;
    if (batchState.value === "planned") return current?.planned_at;
    return current && "started_at" in current ? current.started_at : undefined;
  });
  const canDelete = computed(
    () =>
      Boolean(id && batch.value && !reloadRequired.value) &&
      (batchState.value === "planned" || isTerminalStage(batchState.value)),
  );
  const {
    ask,
    components: dialog,
    confirming,
    failure: deleteFailure,
    pending: deletePending,
    uncertain,
    leave: leaveAfterMissing,
  } = useDeletion({
    operation: deletion,
    kind: "batch",
    available: () => canDelete.value,
    busy: () => busy(),
    refresh: async (client, stillCurrent) => {
      try {
        await read(client);
      } catch (error) {
        if (!stillCurrent()) return false;
        const message = await breweryWsError(client, error);
        if (!stillCurrent()) return false;
        failure.value = message;
        throw error;
      }
    },
    leave: catalog,
  });

  function askDelete(trigger: HTMLElement) {
    const current = batch.value;
    const client = hass.value;
    if (!current || !client) return;
    const state = batchState.value;
    const currentBrew = current.batch.brew;
    const date =
      isTerminalStage(state) && "started_at" in currentBrew
        ? currentBrew.started_at
        : currentBrew.planned_at;
    const name = "recipe" in currentBrew ? currentBrew.recipe.beerjson.name : current.recipe_name;
    if (name === undefined) return;
    const key = isTerminalStage(state)
      ? (`ui.deletion.${state}_batch_prompt` as const)
      : "ui.deletion.batch_prompt";
    const text = i18n.value.t(key, { name, date: formatDateTime(date, client) ?? date });
    const preparedFermentation =
      isTerminalStage(state) &&
      currentBrew.journal?.some(
        (entry) =>
          isFermentationAnchor(entry) && entry.fermentation_batch_id && !hasFermentation(entry),
      );
    const prompt = preparedFermentation
      ? `${text} ${i18n.value.t("ui.deletion.prepared_fermentation_warning")}`
      : text;
    ask(trigger, prompt, (client) =>
      callBreweryWS(client, {
        type: "brewery/batches/delete",
        batch_id: current.batch.id,
        expected_revision: current.revision,
      }),
    );
  }

  const displayDate = computed(() => {
    const current = batch.value?.batch.brew;
    return batchDate({
      status: batchState.value,
      planned_at: current?.planned_at,
      started_at: current && "started_at" in current ? current.started_at : undefined,
      ended_at: terminal.value?.occurred_at,
    });
  });
  function selectMoreAction(
    action: string,
    trigger: HTMLElement,
    download: InstanceType<typeof RecipeExportActions>["download"],
    openCreation: () => void,
    openRecipe: () => void,
  ) {
    if (!id || menuDisabled.value || tab() !== "overview") return;
    switch (action) {
      case "export":
        if (!running.value && !exportPending.value) void exportBatch(trigger, download);
        break;
      case "create":
        openCreation();
        break;
      case "recipe":
        openRecipe();
        break;
      case "reschedule":
        editDate();
        break;
      case "delete":
        askDelete(trigger);
        break;
      case "journal":
        if (batchState.value !== "planned") openJournal(id);
        break;
      case "report":
        if (batchState.value === "cancelled") openReport(id);
        break;
    }
  }

  async function exportBatch(
    trigger: HTMLElement,
    download: InstanceType<typeof RecipeExportActions>["download"],
  ) {
    const epoch = session.connectionEpoch;
    const isCurrent = () =>
      !session.disposed && epoch === session.connectionEpoch && trigger.isConnected;
    const lease = id ? exportLease?.(id) : undefined;
    try {
      await download(lease?.current ?? isCurrent, lease?.reportFailure);
    } finally {
      lease?.release();
    }
    await nextTick();
    await restoreDeletionFocus(
      trigger,
      () => isCurrent() && tab() === "overview" && !pending() && actionFocusAvailable(trigger),
    );
  }

  return {
    preparationPending,
    preparationPlan,
    mountedPreparationPlan,
    reloadPreparation,
    exportPending,
    menuDisabled,
    batchState,
    exportStart,
    canDelete,
    dialog,
    confirming,
    deleteFailure,
    deletePending,
    uncertain,
    leaveAfterMissing,
    displayDate,
    selectMoreAction,
    setExporter,
  };
}
