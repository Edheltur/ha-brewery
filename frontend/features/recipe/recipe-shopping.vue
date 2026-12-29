<script setup lang="ts">
import IngredientIcon from "./ingredient-icon.vue";
import { computed, nextTick, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";
import unitFactors from "../../shared/formatting/shopping-units.json";
import type { ShoppingDraft } from "./shopping-draft";
import DecimalInput from "../../shared/forms/decimal-input.vue";
import { parseDecimal } from "../../shared/forms/form-values";
import {
  calculatedIngredientContext,
  createQuantityFormatter,
  quantityUnitLabel,
  grainAmount,
} from "../../shared/formatting/quantity-format";
import type { RecipeResult } from "../../websocket/models.jsonschema";
import { wsErrorCode } from "../../websocket/home-assistant";
import { openHaDestination } from "../../shared/ha/open-ha-destination";
import HaDestination from "../../shared/ha/ha-destination.vue";
import { useDelayedPending } from "../../shared/components/use-delayed-pending";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";

const props = defineProps<{
  recipe: RecipeResult["recipe"]["beerjson"];
  sourceId: string;
  unknownHopAaIndices?: number[];
  draft?: ShoppingDraft;
  disabled?: boolean;
  stale?: boolean;
  visible: boolean;
}>();
defineSlots<{
  actions(state: {
    count: number;
    sending: boolean;
    loading: boolean;
    send: () => Promise<void>;
    sendDisabled: boolean;
    canOpenList: boolean;
    openList: () => void;
  }): unknown;
}>();
const panel = useTemplateRef<HTMLElement>("panel");
const emit = defineEmits<{ "update:draft": [ShoppingDraft] }>();
const { hass, onlineContext, i18n, formatting } = useRecipeScreenUi();
const yeastTypes = new Set(["ale", "brett", "champagne", "kveik", "lager", "wheat", "wine"]);
const unitFamilies: readonly Readonly<Record<string, number | undefined>>[] = [
  ...unitFactors,
  { each: 1, unit: 1 },
];

const editorFormat = computed(() =>
  createQuantityFormatter(i18n.value, formatting.value.language, formatting.value.numberFormat, {
    useGrouping: false,
    numberingSystem: "latn",
  }),
);
type ShoppingRow = ShoppingDraft["rows"][number];

function initialRows() {
  const ingredients = props.recipe.ingredients;
  const groups = [
    ["fermentable", ingredients.fermentable_additions],
    ["hop", ingredients.hop_additions],
    ["yeast", ingredients.culture_additions?.filter((item) => yeastTypes.has(item.type))],
    [
      "miscellaneous",
      ingredients.miscellaneous_additions?.filter((item) => item.type !== "water agent"),
    ],
  ] as const;

  const purchases = new Map<
    string,
    {
      kind: ShoppingDraft["rows"][number]["kind"];
      type?: string;
      grainGroup?: string;
      name: string;
      unit: string;
      alphaAcid: number | undefined;
      value: number;
    }
  >();
  for (const [kind, items] of groups) {
    for (const [index, ingredient] of (items ?? []).entries()) {
      const { name, amount } = ingredient;
      if (!amount || !Number.isFinite(amount.value) || amount.value <= 0) continue;

      const alphaAcid =
        "alpha_acid" in ingredient && !props.unknownHopAaIndices?.includes(index)
          ? ingredient.alpha_acid?.value
          : undefined;
      const family = unitFamilies.findIndex((units) => Object.hasOwn(units, amount.unit));
      const type = "type" in ingredient ? ingredient.type : undefined;
      const grainGroup = "grain_group" in ingredient ? ingredient.grain_group : undefined;
      const key = JSON.stringify([
        kind,
        type,
        grainGroup,
        name,
        alphaAcid,
        family < 0 ? amount.unit : family,
      ]);
      const purchase = purchases.get(key);
      if (purchase) {
        const units = unitFamilies[family];
        purchase.value +=
          purchase.unit === amount.unit
            ? amount.value
            : (amount.value * units[amount.unit]!) / units[purchase.unit]!;
      } else {
        purchases.set(key, {
          kind,
          type,
          grainGroup,
          name,
          unit: amount.unit,
          alphaAcid,
          value: amount.value,
        });
      }
    }
  }

  return [...purchases.values()].map((row) =>
    row.kind === "fermentable" && row.type === "grain" ? { ...row, ...grainAmount(row) } : row,
  );
}

const source = computed(() => {
  const purchases = initialRows();
  return {
    purchases,
    key: JSON.stringify([
      props.sourceId,
      props.recipe.ingredients,
      props.unknownHopAaIndices ?? [],
    ]),
  };
});
watch(
  source,
  ({ key, purchases }) => {
    if (props.draft?.key === key) return;
    emit("update:draft", {
      key,
      rows: purchases.map(({ value, ...purchase }) => ({
        ...purchase,
        quantity: editorFormat.value.number(
          value,
          purchase.unit,
          calculatedIngredientContext(
            purchase.unit,
            purchase.kind === "fermentable"
              ? purchase.type === "grain"
                ? "grain"
                : "fermentable"
              : "ingredientDose",
          ),
        ),
        selected: true,
      })),
      sending: false,
    });
  },
  { immediate: true },
);

const draft = computed(() => (props.draft?.key === source.value.key ? props.draft : undefined));
const rows = computed(() => draft.value?.rows ?? []);
const ambiguousRows = computed(() => {
  const groups = new Map<string, ShoppingDraft["rows"]>();
  for (const row of rows.value) {
    // Quantities can be edited. A type hint must survive an edit or a send result.
    const key = JSON.stringify([
      baseLabel(row),
      quantityUnitLabel(i18n.value, row.unit),
      row.alphaAcid,
    ]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return new Set([...groups.values()].filter((group) => group.length > 1).flat());
});
const sending = computed(() => draft.value?.sending ?? false);
let disposed = false;
const submission = shallowRef<{
  draft: ShoppingDraft;
  rows: Set<ShoppingRow>;
  destination: ShoppingDraft["destination"];
}>();
const activeSubmission = computed(() =>
  submission.value?.draft === draft.value ? submission.value : undefined,
);
const loading = useDelayedPending(() => (props.visible ? activeSubmission.value : undefined));
onScopeDispose(() => {
  disposed = true;
  if (submission.value) submission.value.draft.sending = false;
});
const result = computed(() => draft.value?.result);
function destinationPath(target: ShoppingDraft["destination"]) {
  const client = hass.value;
  if (!target || !client?.user || client.user.id !== target.userId) return undefined;
  const state = client.states?.[target.entityId];
  if (state && state.state !== "unavailable") {
    return `/todo?${new URLSearchParams({ entity_id: target.entityId })}`;
  }
  return undefined;
}
const shoppingListPath = computed(() =>
  destinationPath(
    activeSubmission.value ? activeSubmission.value.destination : draft.value?.destination,
  ),
);
const uncertainPaths = computed(() =>
  rows.value.flatMap((row) =>
    row.unconfirmed && !activeSubmission.value?.rows.has(row)
      ? [destinationPath(row.unconfirmed)]
      : [],
  ),
);
const unconfirmed = computed(() => uncertainPaths.value.length > 0);
const verificationPath = computed(() => {
  const [first, ...rest] = uncertainPaths.value;
  return first && rest.every((path) => path === first) ? first : "/todo";
});
function openList() {
  if (onlineContext.value && shoppingListPath.value) openHaDestination(shoppingListPath.value);
}
const unavailable = ref(false);
watch(
  () => source.value.key,
  () => {
    unavailable.value = false;
  },
);
const selected = computed(() => rows.value.filter((row) => row.selected && !row.unconfirmed));
const quantities = computed(() =>
  selected.value.map((row) => ({ row, quantity: parseDecimal(row.quantity) })),
);
const invalidQuantities = computed(
  () =>
    new Map(
      quantities.value
        .filter(({ quantity }) => quantity === undefined || quantity <= 0)
        .map(({ row, quantity }) => [row, quantity] as const),
    ),
);
const canSend = computed(
  () => !props.stale && quantities.value.length > 0 && invalidQuantities.value.size === 0,
);
function actionFocus() {
  const root = panel.value?.getRootNode() as ShadowRoot | Document | undefined;
  const active = root?.activeElement;
  return active?.closest(".batch-actions, .shopping-verification") && panel.value?.contains(active)
    ? active
    : undefined;
}

function restoreActionFocus(previous?: Element) {
  const fallback = panel.value?.closest<HTMLElement>('[role="tabpanel"]');
  const root = fallback?.getRootNode() as ShadowRoot | Document | undefined;
  if (!previous || previous.isConnected || !fallback || fallback.style.display === "none") return;
  const active = root?.activeElement;
  const document = fallback.ownerDocument;
  if (active === previous || document.activeElement === document.body)
    fallback.focus({ preventScroll: true });
}

watch(
  [
    () => Boolean(activeSubmission.value || selected.value.length),
    () => Boolean(shoppingListPath.value),
    unconfirmed,
  ],
  async () => {
    const previous = actionFocus();
    await nextTick();
    restoreActionFocus(previous);
  },
);

function quantityError(row: (typeof rows.value)[number]) {
  if (!invalidQuantities.value.has(row)) return;
  const { t } = i18n.value;
  if (!row.quantity.trim()) return t("ui.form.required");
  if (invalidQuantities.value.get(row) === undefined) return t("ui.form.number_invalid");
  const unit = quantityUnitLabel(i18n.value, row.unit);
  const zero = editorFormat.value.number(0, row.unit, "source");
  return t("ui.form.number_gt", { min: unit ? `${zero} ${unit}` : zero });
}
const collidingAlphaAcids = computed(() => {
  const groups = new Map<string, Set<number>>();
  for (const row of rows.value) {
    if (row.alphaAcid === undefined) continue;
    const compact = editorFormat.value.number(row.alphaAcid, "%", "recipeTarget");
    const key = JSON.stringify([baseLabel(row), compact]);
    const values = groups.get(key) ?? new Set<number>();
    values.add(row.alphaAcid);
    groups.set(key, values);
  }
  return groups;
});

function alphaAcidSuffix(row: ShoppingRow) {
  if (row.alphaAcid === undefined) return "";
  const format = editorFormat.value;
  const compact = format.number(row.alphaAcid, "%", "recipeTarget");
  const key = JSON.stringify([baseLabel(row), compact]);
  const distinct = collidingAlphaAcids.value.get(key)?.size ?? 0;
  const value = distinct > 1 ? format.number(row.alphaAcid, "%", "source") : compact;
  return ` (${value} % AA)`;
}

function rowLabel(row: (typeof rows.value)[number]) {
  return ingredientLabel(row) + alphaAcidSuffix(row);
}

function ingredientLabel(row: (typeof rows.value)[number]) {
  const label = baseLabel(row);
  if (!ambiguousRows.value.has(row)) return label;
  const { translateOptional } = i18n.value;
  const type = translateOptional(`ui.shopping.${row.kind}_${row.type?.replaceAll(" ", "_")}`);
  const group = row.grainGroup && translateOptional(`ui.shopping.grain_${row.grainGroup}`);
  const qualifier = group && row.type !== "grain" ? `${type}, ${group}` : group || type;
  return qualifier ? `${label} (${qualifier})` : label;
}

function baseLabel(row: (typeof rows.value)[number]) {
  if (row.kind === "hop" || row.kind === "yeast") {
    return i18n.value.t(`ui.shopping.${row.kind}`, { name: row.name });
  }
  return row.name;
}

function currentDisconnected() {
  return hass.value?.connection?.connected === false;
}

async function send() {
  const client = hass.value;
  const submitted = draft.value;
  if (
    !onlineContext.value ||
    !client ||
    !submitted ||
    props.disabled ||
    submitted.sending ||
    !canSend.value
  )
    return;

  const format = createQuantityFormatter(i18n.value, client.language, client.locale?.number_format);
  const items = quantities.value.map(({ row, quantity }) => ({
    row,
    item: `${rowLabel(row)} — ${format.quantity({ value: quantity!, unit: row.unit }, "source")}`,
  }));

  const previous = actionFocus();
  const operation = {
    draft: submitted,
    rows: new Set(items.map(({ row }) => row)),
    destination: submitted.destination,
  };
  submission.value = operation;
  submitted.sending = true;
  unavailable.value = false;
  submitted.result = undefined;
  submitted.destination = undefined;
  let disconnected = false;
  const connection = client.connection;
  const onDisconnect = () => (disconnected = true);
  connection?.addEventListener("disconnected", onDisconnect);
  const stop = watch(
    onlineContext,
    (attached) => {
      if (!attached) onDisconnect();
    },
    { flush: "sync" },
  );
  const isCurrent = () => !disposed && draft.value === submitted;
  try {
    const entities = await client.callWS<
      { entity_id: string; platform: string; disabled_by: string | null }[]
    >({ type: "config/entity_registry/list" });
    if (!isCurrent() || disconnected) return;
    const target = entities.find(
      ({ entity_id, platform, disabled_by }) =>
        platform === "shopping_list" && entity_id.startsWith("todo.") && disabled_by === null,
    );
    if (!target) {
      unavailable.value = true;
      return;
    }

    let added = 0;
    let failed = 0;
    for (const { row, item } of items) {
      if (!isCurrent() || disconnected || currentDisconnected()) break;
      const current = hass.value;
      const state = current?.states?.[target.entity_id];
      if (!current || !state || state.state === "unavailable") {
        unavailable.value = true;
        break;
      }
      // A replacement may happen before the result arrives. Reserve this one row
      // before writing, so a replacement cannot offer it as a known failed row.
      submitted.destination = { entityId: target.entity_id, userId: client.user?.id };
      row.unconfirmed = submitted.destination;
      try {
        await current.callWS({
          type: "call_service",
          domain: "todo",
          service: "add_item",
          target: { entity_id: target.entity_id },
          service_data: { item },
        });
        if (!isCurrent()) return;
        row.unconfirmed = undefined;
        row.selected = false;
        added++;
      } catch (error) {
        if (!isCurrent()) return;
        if (disconnected || currentDisconnected() || wsErrorCode(error) === 3) break;
        row.unconfirmed = undefined;
        failed++;
      }
      submitted.result = { added, failed };
    }
  } catch {
    // The entity lookup failed before any write was attempted.
    if (isCurrent()) unavailable.value = true;
  } finally {
    stop();
    connection?.removeEventListener("disconnected", onDisconnect);
    if (!disposed) submitted.sending = false;
    if (submission.value === operation) submission.value = undefined;
    if (previous) {
      await nextTick();
      restoreActionFocus(previous);
    }
  }
}
</script>

<template>
  <ha-expansion-panel
    v-if="rows.length"
    ref="panel"
    :key="source.key"
    :header="i18n.t('ui.shopping.title') ?? ''"
  >
    <IngredientIcon slot="leading-icon" kind="shopping" />
    <div
      v-for="(row, index) in rows"
      :key="index"
      class="row"
      :class="{ excluded: !row.selected }"
      role="group"
      :aria-label="rowLabel(row)"
    >
      <ha-checkbox
        :checked.prop="row.selected"
        :disabled.prop="Boolean(disabled || sending || row.unconfirmed)"
        @change="row.selected = ($event.currentTarget as HTMLInputElement).checked"
      >
        <span>
          <span>{{ ingredientLabel(row) }}</span>
          <span v-if="row.alphaAcid !== undefined" class="aa">{{ alphaAcidSuffix(row) }}</span>
        </span>
      </ha-checkbox>
      <DecimalInput
        class="quantity"
        fit-reading
        :value="row.quantity"
        :accessible-label="`${i18n.t('ui.fields.amount')} · ${rowLabel(row)}`"
        :unit="quantityUnitLabel(i18n, row.unit)"
        :disabled="disabled || sending || Boolean(row.unconfirmed) || !row.selected"
        :deferred-error="quantityError(row)"
        @input="row.quantity = $event"
      />
    </div>
    <p v-if="unconfirmed" role="alert">{{ i18n.t("ui.shopping.unconfirmed") }}</p>
    <HaDestination
      v-if="unconfirmed"
      class="shopping-verification"
      :path="verificationPath"
      icon="mdi:cart-outline"
    >
      {{ i18n.t("tasks.actions.check_todo") }}
    </HaDestination>
    <p v-if="unavailable" role="alert">{{ i18n.t("ui.shopping.unavailable") }}</p>
    <p v-if="result?.failed" role="alert">{{ i18n.t("ui.shopping.failed", result) }}</p>
    <p v-else-if="result" role="status">{{ i18n.t("ui.shopping.added", result) }}</p>
    <slot
      name="actions"
      :count="activeSubmission?.rows.size ?? selected.length"
      :sending="sending"
      :loading="loading"
      :send="send"
      :send-disabled="Boolean(disabled || sending || !canSend)"
      :can-open-list="Boolean(shoppingListPath)"
      :open-list="openList"
    />
  </ha-expansion-panel>
</template>

<style scoped>
ha-expansion-panel {
  margin-block: var(--ha-space-4, 16px);
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  overflow-wrap: anywhere;
  gap: var(--ha-space-1, 4px) var(--ha-space-2, 8px);
  margin-block: var(--ha-space-1, 4px);
}
ha-checkbox {
  flex: 1 1 19ch;
  max-width: 100%;
  min-width: 0;
}
ha-checkbox::part(label) {
  min-width: 0;
  white-space: normal;
}
.aa {
  color: var(--secondary-text-color);
  font-size: var(--ha-font-size-s, 12px);
}
.excluded ha-checkbox > span,
.excluded .aa {
  color: var(--disabled-text-color);
}
.quantity {
  margin-inline-start: auto;
}
</style>
