import { computed, shallowRef, watch } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

export interface TransferLink {
  id: string;
  name?: string;
  fermentation_batch_id?: string;
  fermentation_entry_id?: string;
  fermentation_device_id?: string;
}

export function isFermentationAnchor<T extends { type: string }>(
  entry: T,
): entry is Extract<T, { type: "transfer" | "fermenter_preparation" }> {
  return entry.type === "transfer" || entry.type === "fermenter_preparation";
}

interface FermentationBatch {
  id: string;
  device: string | null;
  start: number | null;
  end: number | null;
  roles: Record<string, string>;
}

async function readFermentations(client: HomeAssistant) {
  return client.callWS<{ batches: FermentationBatch[]; recorder?: boolean }>({
    type: "fermentation/batches",
  });
}

export function exactFermentation(
  batches: FermentationBatch[],
  id: string | undefined,
  role: "og" | "fg" | "sg" | "abv" | "final_abv" | "temperature",
) {
  if (!id) return;
  const matches = batches.filter((batch) => batch.id === id);
  const batch = matches[0];
  const entity = batch?.roles[role];
  if (matches.length !== 1 || !batch?.device || !entity) return;
  if (batches.some((other) => other !== batch && Object.values(other.roles).includes(entity)))
    return;
  return { batch, entity };
}

export function useFermentationLookup(
  links: () => readonly TransferLink[],
  trackSourceChanges = false,
  visible: () => boolean = () => true,
  scope?: {
    ui: Pick<ReturnType<typeof useRecipeScreenUi>, "hass" | "onlineContext">;
    batchId: () => string | undefined;
  },
) {
  const { hass, onlineContext } = scope?.ui ?? useRecipeScreenUi();
  const lookup = shallowRef<Awaited<ReturnType<typeof readFermentations>>>();
  const batches = computed(() => lookup.value?.batches ?? []);
  type Lookup = Awaited<ReturnType<typeof readFermentations>>;
  let refreshCurrent: ((current: () => boolean) => Promise<Lookup | undefined>) | undefined;
  const linked = computed(() =>
    links()
      .filter(hasFermentation)
      .map((link) => link.fermentation_batch_id ?? link.fermentation_device_id)
      .join(","),
  );

  watch(
    [
      () => hass.value?.connection,
      () => hass.value?.user?.id,
      () => hass.value?.user?.is_admin,
      linked,
      onlineContext,
      () => scope?.batchId(),
    ],
    ([connection, , , enabled, attached], _, onCleanup) => {
      lookup.value = undefined;
      const client = hass.value;
      if (!attached || !client || !enabled) return;
      let generation = 0;
      let requested = 0;
      let applied = 0;
      let connected = connection?.connected !== false;
      const reset = () => {
        generation++;
        lookup.value = undefined;
      };
      let refreshNeeded = false;
      const refresh = async (current: () => boolean) => {
        if (!connected || !visible() || !current()) return;
        refreshNeeded = false;
        const epoch = generation;
        const sequence = ++requested;
        const result = await readFermentations(client).catch(() => undefined);
        if (!current() || epoch !== generation) return;
        // A newer response in this context is authoritative, including a denial.
        if (sequence < applied) return lookup.value;
        applied = sequence;
        lookup.value = result;
        return result;
      };
      refreshCurrent = refresh;
      const update = () => {
        refreshNeeded = true;
        void refresh(() => true);
      };
      const stopVisibility = watch(visible, (shown) => {
        if (shown && refreshNeeded) update();
      });
      const ready = () => {
        connected = true;
        update();
      };
      const disconnected = () => {
        connected = false;
        reset();
      };
      connection?.addEventListener("ready", ready);
      connection?.addEventListener("disconnected", disconnected);
      const stop = watch(
        [() => hass.value?.entities, () => hass.value?.devices],
        () => {
          if (trackSourceChanges) reset();
          update();
        },
        { flush: trackSourceChanges ? "sync" : "pre" },
      );
      const stopSourceChanges = trackSourceChanges
        ? watch(
            () => hass.value?.states,
            (states, previous) => {
              const batch = batches.value.find((row) => row.id === enabled);
              if (!batch) return;
              const changed = ["start", "end", "sg", "temperature"].some((role) => {
                const entity = batch.roles[role];
                if (!entity) return false;
                const read = (source: typeof states) => source?.[entity]?.state;
                const available = (value: string | undefined) =>
                  value !== undefined && value !== "unknown" && value !== "unavailable";
                return role === "sg" || role === "temperature"
                  ? available(read(states)) !== available(read(previous))
                  : read(states) !== read(previous);
              });
              if (changed) update();
            },
            { flush: "sync" },
          )
        : undefined;
      onCleanup(() => {
        stop();
        stopVisibility();
        stopSourceChanges?.();
        reset();
        refreshCurrent = undefined;
        connection?.removeEventListener("ready", ready);
        connection?.removeEventListener("disconnected", disconnected);
      });
      update();
    },
    { immediate: true, flush: "sync" },
  );
  return {
    data: computed(() => ({
      states: hass.value?.states,
      batches: batches.value,
    })),
    recorder: computed(() => lookup.value?.recorder === true),
    recheck: async (current: () => boolean) => refreshCurrent?.(current),
  };
}

export function useFermentations(links: () => readonly TransferLink[]) {
  return useFermentationLookup(links).data;
}

export type FermentationData = ReturnType<typeof useFermentations>["value"];

export function hasFermentation(link: TransferLink) {
  return Boolean(link.fermentation_entry_id || link.fermentation_device_id);
}

export function resolveFermentation(data: FermentationData, link: TransferLink) {
  return data.batches.find((batch) =>
    link.fermentation_batch_id
      ? batch.id === link.fermentation_batch_id
      : batch.device === link.fermentation_device_id,
  );
}

const secondsByUnit: Readonly<Record<string, number>> = {
  μs: 0.000001,
  ms: 0.001,
  s: 1,
  min: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

export function fermentationStatus(data: FermentationData, link: TransferLink, now: number) {
  if (!hasFermentation(link)) return { status: "unlinked" } as const;
  const batch = resolveFermentation(data, link);
  if (!batch?.device) return { status: "no_data" } as const;
  const date = (role: "start" | "end") => {
    const state = data.states?.[batch.roles[role] ?? ""]?.state;
    if (state === "unknown") return null;
    const instant = Date.parse(state ?? "") / 1000;
    return Number.isFinite(instant) ? instant : batch[role];
  };
  const start = date("start");
  const end = date("end");
  const status =
    start == null
      ? "no_start"
      : start > now
        ? "waiting"
        : end != null && end <= now
          ? "ended"
          : "active";
  const number = (role: string) => {
    const state = data.states?.[batch.roles[role] ?? ""]?.state;
    const value = state?.trim() ? Number(state) : NaN;
    return Number.isFinite(value) ? value : null;
  };
  const duration = number("duration");
  const unit = data.states?.[batch.roles.duration ?? ""]?.attributes?.unit_of_measurement;
  const secondsPerUnit = unit === undefined ? undefined : secondsByUnit[unit];
  return {
    status,
    device: batch.device,
    duration: duration === null || secondsPerUnit === undefined ? null : duration * secondsPerUnit,
    abv: number(status === "ended" ? "final_abv" : "abv"),
    extract: number(status === "ended" ? "final_extract" : "extract"),
    delta: number("delta_extract"),
  } as const;
}
