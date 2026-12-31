import { computed, ref, type Ref } from "vue";
import { readPassportDeadline } from "../../../hops/hop-passport";
import { useRecipeScreenUi } from "../../../../shared/components/recipe-screen-ui";
import {
  callBreweryWS,
  wsErrorCode,
  type HomeAssistant,
} from "../../../../websocket/home-assistant";
import type { Commands } from "../../../../websocket/models.jsonschema";
import type { useBatchSession } from "../../session/use-batch-session";
import { matchesHopWrite, type HopWriteRef } from "./hop-write-receipt";

type Batch = Commands["brewery/batches/get"]["result"];
type Calculation = Commands["brewery/batches/preview_hop_calculation"]["result"];
type SaveRequest = Omit<Commands["brewery/batches/preview_hop_calculation"]["request"], "type">;

export function useHopWrite(
  props: {
    batch: Batch;
    session: ReturnType<typeof useBatchSession>;
    editable: boolean;
    pending: boolean;
    hopWrite: { receipt: HopWriteRef };
  },
  editing: Ref<boolean>,
  close: () => void,
  markPassportConflict: (id: string) => void,
) {
  const { hass, onlineContext } = useRecipeScreenUi();
  const canRecheck = computed(
    () =>
      Boolean(hass.value?.user) &&
      onlineContext.value &&
      !props.pending &&
      !props.session.running.value &&
      !(attempted.value?.inFlight && !attempted.value.acknowledged) &&
      hass.value?.connection?.connected !== false,
  );
  const status = ref<"busy" | "uncertain" | "rejected" | "conflict">();
  const readConflict = ref(false);
  const recheckFailed = ref(false);
  const recoveryOutcome = ref<"editor_save_verified" | "editor_save_conflict">();
  const busyOperation = ref<"save" | "recheck">();
  const attempted = props.hopWrite.receipt;
  const writable = computed(() => props.editable && Boolean(hass.value?.user));
  const draftLocked = computed(
    () => !writable.value || status.value === "busy" || Boolean(attempted.value),
  );
  const blocked = computed(
    () =>
      !writable.value ||
      readConflict.value ||
      props.pending ||
      props.session.reloadRequired.value ||
      !onlineContext.value ||
      status.value === "busy" ||
      Boolean(attempted.value),
  );
  const unresolved = computed(() => Boolean(attempted.value || readConflict.value));
  function requireReadback() {
    recheckFailed.value = false;
    readConflict.value = true;
    props.session.reloadRequired.value = true;
    status.value = "conflict";
  }
  function reconcile(snapshot: Batch, before: NonNullable<typeof attempted.value>) {
    const confirmed = matchesHopWrite(snapshot, before);
    attempted.value = undefined;
    status.value = undefined;
    if (confirmed) close();
    else if (editing.value) status.value = "conflict";
    return confirmed;
  }

  function acceptBatchRead(snapshot: Batch, client: HomeAssistant): boolean {
    if (!unresolved.value) return true;
    const before = attempted.value;
    const active = hass.value;
    if (
      !active?.user ||
      !client.user ||
      active.user.id !== client.user.id ||
      active.user.is_admin !== client.user.is_admin ||
      active.connection !== client.connection ||
      active.connection?.connected === false ||
      (before?.inFlight && !before.acknowledged) ||
      snapshot.batch.id !== props.batch.batch.id ||
      snapshot.revision <
        Math.max(before?.acknowledged?.revision ?? before?.revision ?? 0, props.batch.revision)
    ) {
      props.session.reloadRequired.value = true;
      return false;
    }
    recheckFailed.value = false;
    readConflict.value = false;
    if (before) {
      const confirmed = reconcile(snapshot, before);
      if (!editing.value && busyOperation.value !== "save") {
        recoveryOutcome.value = confirmed ? "editor_save_verified" : "editor_save_conflict";
      }
    } else {
      status.value = editing.value ? "conflict" : undefined;
    }
    return true;
  }

  let recheckToken: symbol | undefined;
  function recheck() {
    if (!canRecheck.value || !unresolved.value) return;
    void props.session.run(async (client) => {
      const epoch = props.session.connectionEpoch;
      const user = client.user;
      const token = (recheckToken = Symbol());
      const current = () =>
        !props.session.disposed &&
        epoch === props.session.connectionEpoch &&
        user?.id === hass.value?.user?.id &&
        Boolean(hass.value?.user);
      busyOperation.value = "recheck";
      status.value = "busy";
      try {
        await props.session.read(client, true, readPassportDeadline);
        if (current() && unresolved.value) recheckFailed.value = true;
      } catch (error) {
        if (!current()) return;
        if (wsErrorCode(error) === "batch_not_found") throw error;
        recheckFailed.value = true;
      } finally {
        if (token === recheckToken) {
          busyOperation.value = undefined;
          if (status.value === "busy") status.value = attempted.value ? "uncertain" : "conflict";
        }
      }
    }, true);
  }

  const refused = new Set([
    "unauthorized",
    "invalid_format",
    "planning_unavailable",
    "invalid_planning",
    "invalid_planning_field",
    "recipe_not_found",
  ]);

  function submit(
    request: SaveRequest | undefined,
    result: Calculation | undefined,
    range: Commands["brewery/batches/calculate_current_hop_range"]["result"] | undefined,
    waitingForPreview: boolean,
    beginWrite: () => void,
    rejectConfirmation: (refresh: boolean) => void,
  ) {
    const confirmationId = result?.confirmation_id;
    const rangeId = confirmationId ? range?.range_id : undefined;
    if (blocked.value || !request || waitingForPreview) return;
    void props.session.run(async (client) => {
      const epoch = props.session.connectionEpoch;
      const user = client.user?.id;
      const current = () =>
        !props.session.disposed &&
        onlineContext.value &&
        epoch === props.session.connectionEpoch &&
        hass.value?.user?.id === user;
      busyOperation.value = "save";
      status.value = "busy";
      beginWrite();
      const receipt = (attempted.value = {
        inFlight: true,
        additions: request.additions,
        batchId: request.batch_id,
        calculation: confirmationId && result?.current.status === "available" ? result : undefined,
        selectedRange: rangeId ? range?.current : undefined,
        revision: request.expected_revision,
        basis: result?.draft.basis,
        packages: result?.draft.packages,
      });
      try {
        const ack = await readPassportDeadline(
          callBreweryWS(client, {
            type: "brewery/batches/save_hop_plan",
            ...request,
            ...(confirmationId && { confirmation_id: confirmationId }),
            ...(rangeId && { range_id: rangeId }),
          }),
        );
        if (attempted.value !== receipt) return;
        attempted.value = {
          ...receipt,
          acknowledged: { revision: ack.revision, plan: ack.batch.hop_plan },
        };
        if (!current() || !writable.value) return;
        await props.session.read(client, true, readPassportDeadline);
      } catch (error) {
        if (!current()) return;
        const code = wsErrorCode(error);
        const conflict = error as { translation_placeholders?: { package_id?: unknown } };
        const packageId = conflict?.translation_placeholders?.package_id;
        if (!attempted.value?.acknowledged && code === "hop_confirmation_stale") {
          attempted.value = undefined;
          status.value = undefined;
          rejectConfirmation(Boolean(confirmationId && result?.current.status !== "available"));
        } else if (
          !attempted.value?.acknowledged &&
          code === "hop_plan_passport_conflict" &&
          typeof packageId === "string"
        ) {
          attempted.value = undefined;
          status.value = undefined;
          markPassportConflict(packageId);
        } else if (
          !attempted.value?.acknowledged &&
          typeof code === "string" &&
          refused.has(code)
        ) {
          attempted.value = undefined;
          status.value = "rejected";
        }
      } finally {
        busyOperation.value = undefined;
        if (status.value === "busy") status.value = attempted.value ? "uncertain" : undefined;
        const pendingReceipt = attempted.value;
        if (pendingReceipt?.additions === receipt.additions) {
          attempted.value = { ...pendingReceipt, inFlight: false };
          props.session.reloadRequired.value = true;
        }
      }
    });
  }

  function clearStatus() {
    if (!attempted.value) status.value = undefined;
  }
  function startDraft() {
    recoveryOutcome.value = undefined;
  }
  function preserveReceiptOnUserChange() {
    if (attempted.value) props.session.reloadRequired.value = true;
  }

  return {
    attempted,
    writable,
    draftLocked,
    blocked,
    status,
    unresolved,
    readConflict,
    busyOperation,
    canRecheck,
    recheckFailed,
    recoveryOutcome,
    requireReadback,
    acceptBatchRead,
    recheck,
    submit,
    clearStatus,
    startDraft,
    preserveReceiptOnUserChange,
  };
}
