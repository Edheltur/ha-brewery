import { computed, ref, shallowRef, type Ref } from "vue";
import { decimalFormatter } from "../../../../shared/forms/form-values";
import { createRegionalNumberFormatter } from "../../../../shared/formatting/quantity-format";
import type { HomeAssistant } from "../../../../websocket/home-assistant";
import type BreweryForm from "../../../../shared/forms/brewery-form.vue";
import type { FormDefinition, FormValues } from "../../../../shared/forms/models.jsonschema";
import type { useI18n } from "../../../../shared/localization/localization";
import type { Commands } from "../../../../websocket/models.jsonschema";

type Batch = Commands["brewery/batches/get"]["result"];

type Patch = { type: "brewery/batches/set_mash_ph_target" } & Omit<
  Commands["brewery/batches/set_mash_ph_target"]["request"],
  "batch_id" | "expected_revision"
>;
export function mashPhTarget(values: FormValues) {
  const { mash_ph_lower: lower, mash_ph_upper: upper } = values;
  if (
    typeof lower === "number" &&
    typeof upper === "number" &&
    0 <= lower &&
    lower < upper &&
    upper <= 14
  )
    return { lower, upper };
  return undefined;
}

const mashPhRows: NonNullable<FormDefinition["rows"]> = [["mash_ph_lower", "mash_ph_upper"]];
export const mashPhNames = new Set(mashPhRows[0]);
export function useMashPhEditor(
  batch: Readonly<Ref<Batch | undefined>>,
  hass: Readonly<Ref<HomeAssistant | undefined>>,
  i18n: ReturnType<typeof useI18n>,
  reloadRequired: Readonly<Ref<boolean>>,
  submit: (command?: Patch) => void,
  blocked: () => boolean,
) {
  const mashPhFormView = shallowRef<InstanceType<typeof BreweryForm>>();
  const mashPhDraft = shallowRef<FormValues>();
  const mashPhBase = computed(() => batch.value?.edit_form);
  const mashPhForm = computed<FormDefinition | undefined>(() => {
    const base = mashPhBase.value;
    const schema = base?.schema.filter(({ name }) => mashPhNames.has(name));
    return base && schema?.length ? { data: base.data, schema, rows: mashPhRows } : undefined;
  });
  const savedMashPh = computed(() => {
    const saved = batch.value?.batch.clarifications?.mash_ph_target;
    const planned = batch.value?.edit_form;
    return saved ?? (planned && mashPhTarget(planned.data));
  });
  const phNumber = computed(
    () =>
      createRegionalNumberFormatter(
        hass.value?.language ?? "en",
        hass.value?.locale?.number_format,
        {
          minimumFractionDigits: 2,
          maximumFractionDigits: 20,
        },
      ).format,
  );
  const phInputNumber = computed(() => {
    const format = decimalFormatter(
      hass.value?.language ?? "en",
      hass.value?.locale?.number_format,
    );
    const separator = format(0.1).slice(1, -1);
    return (value: number) => {
      const text = format(value);
      const fraction = text.split(separator)[1];
      return fraction === undefined
        ? `${text}${separator}00`
        : fraction.length === 1
          ? `${text}0`
          : text;
    };
  });
  const authorMashPh = computed(() => batch.value?.author_mash_ph);

  const phCommitted = ref(false);
  const phOrderError = computed(() => {
    if (!phCommitted.value || !mashPhDraft.value) return undefined;
    const { mash_ph_lower: lower, mash_ph_upper: upper } = mashPhDraft.value;
    if (
      typeof lower === "number" &&
      typeof upper === "number" &&
      lower <= 14 &&
      upper >= 0 &&
      lower >= upper
    )
      return i18n.value.t("ui.planning.invalid_mash_ph");
    return undefined;
  });
  const invalidMashPh = computed(
    () => !!mashPhForm.value && !mashPhTarget(mashPhDraft.value ?? mashPhForm.value.data),
  );

  const mashPhDefaults = computed(() => {
    const defaults = mashPhBase.value?.data;
    const lower = defaults?.mash_ph_lower_default;
    const upper = defaults?.mash_ph_upper_default;
    return typeof lower === "number" && typeof upper === "number" ? { lower, upper } : undefined;
  });
  const restoreMashPhLabel = computed(() => {
    const defaults = mashPhDefaults.value;
    if (!defaults) return i18n.value.t("ui.planning.mash_ph_target");
    return i18n.value.t("ui.planning.restore_mash_ph", {
      range: `${phInputNumber.value(defaults.lower)}–${phInputNumber.value(defaults.upper)}`,
    });
  });
  const canRestoreMashPh = computed(() => {
    const defaults = mashPhDefaults.value;
    const current = mashPhDraft.value ?? mashPhForm.value?.data;
    return (
      !!defaults &&
      !reloadRequired.value &&
      (current?.mash_ph_lower !== defaults.lower || current?.mash_ph_upper !== defaults.upper)
    );
  });

  function restoreMashPh() {
    if (blocked()) return;
    const defaults = mashPhDefaults.value;
    if (!defaults || !canRestoreMashPh.value) return;
    const values = { mash_ph_lower: defaults.lower, mash_ph_upper: defaults.upper };
    mashPhFormView.value?.setNumbers(values);
    saveMashPh(values);
  }

  function changeMashPh(_name: string, values: FormValues) {
    if (blocked()) return;
    phCommitted.value = false;
    mashPhDraft.value = values;
    submit();
  }

  function leaveMashPh(event: FocusEvent) {
    const pair = (event.target as Element).closest(".short-pair");
    if (pair && !pair.contains(event.relatedTarget as Node | null)) phCommitted.value = true;
    if ((event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) return;
    if (mashPhDraft.value) saveMashPh(mashPhDraft.value);
  }

  function completeMashPhOnEnter(event: KeyboardEvent) {
    if (
      !mashPhDraft.value ||
      !event.composedPath().some((node) => node instanceof HTMLInputElement)
    )
      return;
    event.preventDefault();
    saveMashPh(mashPhDraft.value);
  }

  function saveMashPh(values: FormValues) {
    if (blocked()) return;
    phCommitted.value = true;
    mashPhDraft.value = values;
    const target = mashPhTarget(values);
    if (target)
      submit({
        type: "brewery/batches/set_mash_ph_target",
        mash_ph_target: target,
      });
  }

  const phEditorVersion = ref(0);
  function resetMashPh() {
    mashPhDraft.value = undefined;
    phEditorVersion.value++;
  }
  return {
    mashPhFormView,
    mashPhDraft,
    mashPhForm,
    savedMashPh,
    phNumber,
    phInputNumber,
    authorMashPh,
    phOrderError,
    invalidMashPh,
    restoreMashPhLabel,
    canRestoreMashPh,
    restoreMashPh,
    changeMashPh,
    leaveMashPh,
    completeMashPhOnEnter,
    saveMashPh,
    phEditorVersion,
    resetMashPh,
  };
}
