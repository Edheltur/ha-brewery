import { waitForUi } from "../wait-for-ui";
import { expect, vi } from "vitest";
import { nextTick } from "vue";
import type { Targets } from "../../features/water/water-profile-selection";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { createBreweryCard, type CardElement } from "./brewery-card";
import { batchCreateForm, recipeEntry, stout } from "./brewery-card-helpers";

export function detachAndExpire(card: CardElement) {
  const timers = vi.spyOn(window, "setTimeout");
  try {
    card.remove();
    const expire = timers.mock.calls.find(([, delay]) => delay === 300_000)?.[0] as () => void;
    expect(expire).toBeTypeOf("function");
    expire();
  } finally {
    timers.mockRestore();
  }
}

export const names = ["mash_water_volume", "sparge_water_volume", "sparge_water_reserve_volume"];

export const planningSchema = [
  {
    name: "planned_at",
    label_key: "brew.fields.planned_at",
    required: true,
    selector: { datetime: {} },
  },
  ...names.map((name) => ({
    name,
    label_key: `batch.fields.${name}`,
    required: true,
    selector: { number: { mode: "box", min: 0, step: "any", unit_of_measurement: "l" } },
  })),
];

export const mashPhFields = ["lower", "upper"].map((limit) => ({
  name: `mash_ph_${limit}`,
  label_key: `ui.planning.mash_ph_${limit}`,
  required: true,
  selector: { number: { mode: "box", min: 0, max: 14, step: "any" } },
}));

export const mashPhDefaults = {
  mash_ph_lower: 5.2,
  mash_ph_upper: 5.6,
  mash_ph_lower_default: 5.2,
  mash_ph_upper_default: 5.6,
};

export const noGrainPreview = { options: [], grain: { has_grain: false } };

export async function openPlanFromCatalog(root: ShadowRoot) {
  await waitForUi(() => expect(root.querySelector(".recipes ha-list-item-button")).toBeTruthy());
  root.querySelector<HTMLElement>(".recipes ha-list-item-button")!.click();
  const plan = () =>
    [...root.querySelectorAll("ha-button")].find((item) =>
      item.textContent?.includes("Plan a batch"),
    );
  await waitForUi(() => expect(plan()).toBeTruthy());
  plan()!.click();
}

export function planningReviewFixture(
  user: string,
  batchId?: string,
  originalSparge = 15,
  saveVolumes?: (request: Record<string, unknown>) => unknown,
) {
  const planned_at = "2026-12-10T12:15:00";
  const { form } = batchCreateForm({
    schema: [
      ...planningSchema,
      { name: "scale_recipe", label_key: "ui.planning.scale_recipe", selector: { boolean: {} } },
      ...mashPhFields,
    ],
    data: {
      planned_at,
      mash_water_volume: 23,
      sparge_water_volume: originalSparge,
      sparge_water_reserve_volume: 2,
      scale_recipe: false,
      ...mashPhDefaults,
    },
  });
  const state = {
    revision: 1,
    batchRevision: 10,
    basis: { mash: 23, sparge: originalSparge } as { mash: number | null; sparge: number | null },
    scaleAvailable: true,
    nonGrain: false,
    waterTargets: undefined as Targets | undefined,
    legacySalts: false,
    waterPlanStatus: undefined as "accepted" | "outdated" | undefined,
    externallyStarted: false,
    canStart: false,
    hopPlanOutdated: false,
    readFails: false,
    readGate: undefined as Promise<void> | undefined,
    savedMash: 23 as number | undefined,
    savedSparge: originalSparge,
    savedReserve: 2,
    originalTarget: undefined as number | undefined,
    savedScale: undefined as number | undefined,
    scalingOutdated: false,
    waterPlan: undefined as Record<string, unknown> | undefined,
    kettleResidualEnabled: false,
    savedResidual: undefined as number | undefined,
    language: "en",
    layout: "panel",
  };
  const previews: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const waterPreviews: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
  const callWS = vi.fn(async (request: Record<string, unknown>) => {
    switch (request.type) {
      case "brewery/recipes/list":
        return [recipeEntry(stout)];
      case "brewery/recipes/get":
        return stout;
      case "brewery/batches/list":
        return batchId
          ? [
              {
                batch_id: batchId,
                recipe_id: "stout",
                recipe_name: "Dry stout",
                planned_at: planned_at + "Z",
                status: "planned",
              },
            ]
          : [];
      case "brewery/batches/create_form":
        return { form, recipe_name: "Dry stout", recipe_revision: state.revision };
      case "brewery/batches/get": {
        if (state.readGate) await state.readGate;
        if (state.readFails) throw new Error("Read failed");
        if (state.externallyStarted)
          return {
            batch: {
              id: batchId,
              brew: { planned_at, started_at: planned_at, recipe: stout.recipe },
            },
            revision: state.batchRevision + 1,
          };
        const editForm = {
          ...form,
          schema: [
            ...form.schema.filter(
              (field) =>
                state.scaleAvailable || (field as { name: string }).name !== "scale_recipe",
            ),
            ...(state.kettleResidualEnabled
              ? [
                  {
                    name: "expected_kettle_residual_volume",
                    label_key: "ui.planning.expected_kettle_residual_volume",
                    selector: { number: { mode: "box", min: 0, step: "any" } },
                  },
                ]
              : []),
          ],
          data: {
            ...Object.fromEntries(
              Object.entries(form.data).filter(
                ([name]) => state.scaleAvailable || name !== "scale_recipe",
              ),
            ),
            mash_water_volume: state.savedMash,
            sparge_water_volume: state.savedSparge,
            sparge_water_reserve_volume: state.savedReserve,
            scale_recipe: state.savedScale !== undefined,
            ...(state.savedResidual !== undefined && {
              expected_kettle_residual_volume: state.savedResidual,
            }),
          },
        };
        const target =
          state.originalTarget === undefined || state.scalingOutdated
            ? undefined
            : state.originalTarget * (state.savedScale ?? 1);
        return {
          batch: {
            id: batchId,
            brew: {
              planned_at: planned_at + "Z",
              ...(state.legacySalts && { recipe_id: "stout" }),
            },
            recipe_scale: state.savedScale,
            ...(state.savedResidual !== undefined && {
              clarifications: {
                expected_kettle_residual_volume: {
                  volume: { value: state.savedResidual, unit: "l" },
                  temperature: { value: 20, unit: "C" },
                },
              },
            }),
            ...(state.waterPlan ? { water_plan: state.waterPlan } : {}),
            ...(state.legacySalts
              ? {
                  water_plan: {
                    salt_additions: {
                      calcium_chloride_dihydrate: { mash: { value: 1.15, unit: "g" } },
                    },
                  },
                }
              : {}),
          },
          water_targets: state.waterTargets,
          water_plan_status:
            state.waterPlanStatus ?? (state.legacySalts || state.canStart ? "accepted" : undefined),
          fermenter_target_l: target,
          planned_kettle_post_boil_l:
            target === undefined ? undefined : target + (state.savedResidual ?? 0),
          effective_recipe: state.scalingOutdated
            ? undefined
            : target === undefined
              ? stout.recipe
              : {
                  ...stout.recipe,
                  beerjson: { ...stout.recipe.beerjson, batch_size: { value: target, unit: "l" } },
                },
          scaling_outdated: state.scalingOutdated,
          recipe_revision: state.revision,
          revision: state.batchRevision,
          edit_form: editForm,
          hop_plan_outdated: state.hopPlanOutdated,
          start_form: state.canStart ? { schema: [], data: {} } : undefined,
          original_water_volumes: state.basis,
          ...(state.nonGrain ? { water_scaling_mode: "total" } : {}),
        };
      }
      case "brewery/batches/preview_grain": {
        const mass = { value: 2, unit: "kg" };
        const labels = state.revision % 2 ? ["Pale", "Vienna"] : ["Vienna", "Pale"];
        return {
          options: labels.map((name, index) => ({ index, name, mass })),
          grain: { has_grain: true, total_mass: mass, milling_mass: mass },
        };
      }
      case "brewery/batches/preview_draft_water_plan": {
        request.id = waterPreviews.length + 1;
        const preview = Promise.withResolvers<unknown>();
        waterPreviews.push(preview);
        return preview.promise;
      }
      case "brewery/batches/preview_scaling": {
        const preview = Promise.withResolvers<unknown>();
        previews.push(preview);
        return preview.promise;
      }
      case "brewery/batches/create":
      case "brewery/batches/patch_cooling":
      case "brewery/batches/set_water_volumes":
        return saveVolumes ? saveVolumes(request) : Promise.withResolvers<never>().promise;
      default:
        throw new Error(String(request.type));
    }
  });
  let card: CardElement;
  let connection: EventTarget;
  function mount() {
    const socket = Object.assign(new EventTarget(), {
      connected: true,
      subscribeMessage: async () => async () => {},
    });
    connection = socket;
    card = createBreweryCard();
    card.layout = state.layout;
    card.preview = false;
    card.setConfig({ navigation_history: false });
    card.hass = {
      language: state.language,
      callWS: callWS as HomeAssistant["callWS"],
      user: { id: user, is_admin: true },
      config: { time_zone: "UTC" },
      connection: socket,
    };
    document.body.append(card);
    return card.shadowRoot!;
  }
  let root = mount();
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLElement>("button, ha-button, ha-icon-button")].find(
      (element) => (element.getAttribute("label") ?? element.textContent?.trim()) === label,
    );
  const input = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
  const requests = (type: string) =>
    callWS.mock.calls.map(([request]) => request).filter((request) => request.type === type);
  return {
    state,
    previews,
    waterPreviews,
    button,
    input,
    requests,
    lastRead: () =>
      callWS.mock.results[
        callWS.mock.calls.findLastIndex(([request]) => request.type === "brewery/batches/get")
      ]?.value,
    root: () => root,
    enter(selector: string, value: string) {
      const field = input(selector);
      field.value = value;
      field.dispatchEvent(new Event("input"));
    },
    writes: () => [
      ...requests("brewery/batches/create"),
      ...requests("brewery/batches/set_water_volumes"),
    ],
    confirm: () => root.querySelector<HTMLButtonElement>("form .confirm")!,
    async open(edit = true, editLabel = "Add water preparation") {
      if (!batchId) return openPlanFromCatalog(root);
      const row = () => root.querySelector<HTMLElement>(".batches ha-list-item-button");
      await waitForUi(() => expect(row()).toBeTruthy());
      row()!.click();
      const technology = () => root.querySelector<HTMLElement>("#batch-tab-technology");
      await waitForUi(() => expect(technology()).toBeTruthy());
      if (edit) await waitForUi(() => expect(button(editLabel)).toBeTruthy());
      technology()!.click();
      await nextTick();
      if (edit) button(editLabel)!.click();
    },
    card: () => card,
    replace(between?: () => void, cold = false) {
      if (cold) detachAndExpire(card);
      else card.remove();
      between?.();
      root = mount();
    },
    reconnect() {
      connection.dispatchEvent(new Event("disconnected"));
      connection.dispatchEvent(new Event("ready"));
    },
    scaling(enabled: boolean) {
      const selector = [
        ...root.querySelectorAll<HTMLElement & { name: string }>("ha-selector"),
      ].find((element) => element.name === "scale_recipe")!;
      selector.dispatchEvent(new CustomEvent("value-changed", { detail: { value: enabled } }));
    },
  };
}
