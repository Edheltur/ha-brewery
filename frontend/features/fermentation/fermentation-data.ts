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

export async function readFermentations(client: HomeAssistant) {
  return client.callWS<{ batches: FermentationBatch[]; recorder?: boolean }>({
    type: "fermentation/batches",
  });
}

export function exactFermentation(
  batches: FermentationBatch[],
  id: string | undefined,
  role: "sg" | "temperature",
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

export function useFermentations(
  links: () => readonly TransferLink[],
  invalidateOnRegistryChange = false,
) {
  const { hass, onlineContext } = useRecipeScreenUi();
  const batches = shallowRef<FermentationBatch[]>([]);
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
    ],
    ([connection, , , enabled, attached], _, onCleanup) => {
      batches.value = [];
      const client = hass.value;
      if (!attached || !client || !enabled) return;
      let generation = 0;
      const reset = () => {
        generation++;
        batches.value = [];
      };
      const refresh = async () => {
        const requested = ++generation;
        try {
          const result = await readFermentations(client);
          if (requested === generation) batches.value = result.batches;
        } catch {
          if (requested === generation) batches.value = [];
        }
      };
      connection?.addEventListener("ready", refresh);
      connection?.addEventListener("disconnected", reset);
      const stop = watch(
        [() => hass.value?.entities, () => hass.value?.devices],
        () => {
          if (invalidateOnRegistryChange) reset();
          if (connection?.connected !== false) void refresh();
        },
        { flush: invalidateOnRegistryChange ? "sync" : "pre" },
      );
      const stopTiming = invalidateOnRegistryChange
        ? watch(
            () => {
              const batch = batches.value.find((row) => row.id === enabled);
              if (!batch) return;
              const states = hass.value?.states;
              return JSON.stringify([
                states?.[batch.roles.start ?? ""]?.state,
                states?.[batch.roles.end ?? ""]?.state,
              ]);
            },
            (next, previous) => {
              if (next !== undefined && previous !== undefined && connection?.connected !== false)
                void refresh();
            },
            { flush: "sync" },
          )
        : undefined;
      onCleanup(() => {
        stop();
        stopTiming?.();
        reset();
        connection?.removeEventListener("ready", refresh);
        connection?.removeEventListener("disconnected", reset);
      });
      if (connection?.connected !== false) void refresh();
    },
    { immediate: true, flush: "sync" },
  );
  return computed(() => ({
    states: hass.value?.states,
    batches: batches.value,
  }));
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
