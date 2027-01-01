import { useStore } from "@nanostores/vue";
import { computed, type Ref } from "vue";
import { collectValues } from "../../../shared/forms/form-values";
import type { FormValues } from "../../../shared/forms/models.jsonschema";
import type { HomeAssistant } from "../../../websocket/home-assistant";
import type { Commands } from "../../../websocket/models.jsonschema";
import { volumes, waterVolumes } from "../technology/water/water-volumes";
import type { BatchCreation } from "./batch-creation";

export function useBatchCreation({
  id,
  recipeId,
  creation,
  creationPlan,
  hass,
  reloadRequired,
  running,
  pending,
  date,
  run,
  clearDraft,
}: {
  id?: string;
  recipeId: string;
  creation: BatchCreation;
  creationPlan: Readonly<Ref<Commands["brewery/batches/create_form"]["result"] | undefined>>;
  hass: Readonly<Ref<HomeAssistant | undefined>>;
  reloadRequired: Readonly<Ref<boolean>>;
  running: Readonly<Ref<boolean>>;
  pending: () => boolean;
  date: (values: FormValues, client: HomeAssistant) => string | undefined;
  run: (action: (client: HomeAssistant) => Promise<void>) => Promise<void>;
  clearDraft: () => void;
}) {
  const attempt = useStore(creation.state);
  const uncertainCreate = computed(() =>
    attempt.value?.phase === "uncertain" ? attempt.value.request : undefined,
  );
  const creationFields = computed(() => {
    const base = creationPlan.value?.form;
    if (!base) return undefined;
    const { planned_at } = base.data;
    const data: FormValues = planned_at === undefined ? {} : { planned_at };
    const defaults: FormValues = {};
    for (const name of volumes) {
      // The soda form carries fixed charges in data without a matching selector.
      if (
        !base.schema.some((field) => field.name === name) &&
        typeof base.data[name] === "number"
      ) {
        defaults[name] = base.data[name];
      }
    }
    const schema = base.schema.flatMap((field) => {
      if (field.name === "planned_at") return [field];
      if (!volumes.some((name) => name === field.name)) return [];
      const { values, errors } = collectValues([field], base.data);
      if (!errors[field.name]) {
        Object.assign(defaults, values);
        return [];
      }
      return field.name === "sparge_water_reserve_volume" || "depends_on" in field
        ? []
        : [{ ...field, helper_key: "ui.planning.volume_input_needed" }];
    });
    return {
      definition: { schema, data },
      defaults,
      key: schema.map(({ name }) => name).join(","),
    };
  });

  const canRepeatCreate = computed(
    () =>
      !id &&
      Boolean(uncertainCreate.value && creationPlan.value && hass.value?.user) &&
      !reloadRequired.value &&
      !running.value &&
      !pending(),
  );

  function repeatCreate() {
    if (!canRepeatCreate.value) return;
    void run(async (client) => {
      if (client.user && (await creation.repeat(client))) clearDraft();
    });
  }

  function createBatch(values: FormValues) {
    void run(async (client) => {
      const plan = creationPlan.value;
      if (!client.user || !plan || reloadRequired.value || uncertainCreate.value) return;
      const planned_at = date(values, client);
      const water = waterVolumes({ ...creationFields.value?.defaults, ...values });
      if (!planned_at || !water) return;
      const created = await creation.create(client, {
        recipe_id: recipeId,
        planned_at,
        ...water,
        expected_recipe_revision: plan.recipe_revision,
        grain_conditioning: 2,
        use_prechiller: false,
      });
      if (created) clearDraft();
    });
  }

  return { attempt, uncertainCreate, creationFields, canRepeatCreate, repeatCreate, createBatch };
}
