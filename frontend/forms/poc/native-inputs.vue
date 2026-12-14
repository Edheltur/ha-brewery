<script setup lang="ts">
import { computed, ref, shallowRef, type DefineComponent } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import { parseDecimal } from "../form-values";

const { hass } = defineProps<{ hass: HomeAssistant }>();
const loadCalendar = ref(false);
const calendarReady = ref(false);
const regionalFormat = ref("");
const locale = computed(() => ({
  ...hass.locale,
  language: hass.language,
  number_format: regionalFormat.value || hass.locale?.number_format,
}));
// These experimental bindings are scoped to the PoC, including selectors the app does not use.
type ExperimentalElement = DefineComponent<Record<string, unknown>>;
const HaInput = "ha-input" as unknown as ExperimentalElement;
const HaSelector = "ha-selector" as unknown as ExperimentalElement;
const HaDateInput = "ha-date-input" as unknown as ExperimentalElement;
const HaTimeInput = "ha-time-input" as unknown as ExperimentalElement;
const HaButton = "ha-button" as unknown as ExperimentalElement;
const datetimeSelector = { datetime: {} };
const dateSelector = { date: {} };
const inputDate = ref("");
const inputTimestamp = ref("");
const selectorDate = ref<string>();
const selectorTimestamp = ref<string>();
const candidate = ref("outlined");
const raw = ref("");
const related = ref("");
const date = ref<string>();
const time = ref<string>();
const pending = ref(false);
const failed = ref(false);
const visible = ref(true);
const discrete = ref(false);
const confirmations = ref(0);
const cancellations = ref(0);
const lastEvent = shallowRef<{ type: string; value: unknown }>();
const submitted = shallowRef<object>();
const numberSelector = { number: { mode: "box", step: "any" } };
const textSelector = { text: {} };
const russian = computed(() => hass.language === "ru");
const label = computed(() => (russian.value ? "Объём раствора" : "Solution volume"));
const number = computed(() => parseDecimal(raw.value));
const error = computed(() => {
  if (!raw.value) return "";
  if (number.value === undefined) return russian.value ? "Введите число" : "Enter a number";
  if (Math.abs(number.value) > 30) return russian.value ? "Вне диапазона" : "Out of range";
  if (discrete.value && (!Number.isInteger(number.value) || number.value % 2 !== 0)) {
    return russian.value ? "Шаг 2" : "Step 2";
  }
  return "";
});
const timestamp = computed(() =>
  date.value && time.value ? `${date.value}T${time.value}` : undefined,
);
const ready = ref(false);
void customElements.whenDefined("ha-selector").then(() => (ready.value = true));

function tryCalendar() {
  loadCalendar.value = true;
  void Promise.all(
    ["ha-date-input", "ha-time-input"].map((tag) => customElements.whenDefined(tag)),
  ).then(() => (calendarReady.value = true));
}

function seedCalendar() {
  date.value = "2026-12-14";
  time.value = "15:31:45";
}

function observe(event: Event, value: unknown) {
  if (pending.value) return;
  lastEvent.value = { type: event.type, value };
  if (event.type !== "change") raw.value = String(value ?? "");
}

function readInput(event: Event) {
  observe(event, (event.currentTarget as HTMLInputElement).value);
}

function readSelector(event: CustomEvent<{ value?: unknown }>) {
  observe(event, event.detail.value);
}

function readPart(part: "date" | "time", event: CustomEvent<{ value?: string }>) {
  if (pending.value) return;
  lastEvent.value = { type: `${part}:${event.type}`, value: event.detail.value ?? null };
  (part === "date" ? date : time).value = event.detail.value || undefined;
}

function setNumbers() {
  related.value = locale.value.number_format === "decimal_comma" ? "2,12547" : "2.12547";
}

function confirm() {
  if (pending.value || error.value) return;
  confirmations.value += 1;
  pending.value = true;
  failed.value = false;
  submitted.value = { number: number.value, date: date.value, timestamp: timestamp.value };
}

function cancel() {
  if (pending.value) return;
  cancellations.value += 1;
  raw.value = "";
  related.value = "";
  date.value = undefined;
  time.value = undefined;
  failed.value = false;
}

function reject() {
  pending.value = false;
  failed.value = true;
}
</script>

<template>
  <section class="experiment">
    <label>
      Number control
      <select v-model="candidate" :disabled="pending">
        <option value="native">Native decimal text</option>
        <option value="outlined">ha-input outlined</option>
        <option value="material">ha-input material</option>
        <option value="text">ha-selector-text</option>
        <option value="number">ha-selector-number</option>
      </select>
    </label>
    <label>
      Regional number format
      <select v-model="regionalFormat" :disabled="pending">
        <option value="">From Home Assistant</option>
        <option value="decimal_comma">Decimal comma</option>
        <option value="comma_decimal">Decimal point</option>
      </select>
    </label>
    <div class="actions">
      <label><input v-model="discrete" type="checkbox" :disabled="pending" /> Step 2</label>
      <button type="button" :disabled="pending" @click="visible = !visible">Toggle field</button>
      <button type="button" :disabled="pending" @click="setNumbers">Set related number</button>
      <output>{{ related }}</output>
    </div>

    <form @submit.prevent="confirm">
      <div v-if="visible" class="field number-probe">
        <label v-if="candidate === 'native'">
          {{ label }}
          <input
            type="text"
            inputmode="decimal"
            :value="raw"
            :disabled="pending"
            :aria-invalid="!!error"
            aria-describedby="poc-number-description"
            @input="readInput"
            @change="readInput"
          />
          <span id="poc-number-description">{{ error || "L" }}</span>
        </label>
        <HaInput
          v-else-if="candidate === 'outlined' || candidate === 'material'"
          type="text"
          inputmode="decimal"
          :appearance="candidate"
          :label.prop="label"
          :value.prop="raw"
          :disabled.prop="pending"
          :invalid.prop="!!error"
          :validationMessage.prop="error"
          hint="±30"
          with-clear
          @input="readInput"
          @change="readInput"
        >
          <span slot="end">L</span>
        </HaInput>
        <HaSelector
          v-else-if="ready"
          :key="candidate"
          :hass.prop="hass"
          :selector.prop="candidate === 'number' ? numberSelector : textSelector"
          :label.prop="label"
          :value.prop="candidate === 'number' ? number : raw"
          :disabled.prop="pending"
          @value-changed="readSelector"
        />
      </div>
      <div class="actions">
        <button type="button" :disabled="loadCalendar || !ready || pending" @click="tryCalendar">
          Load calendar candidates
        </button>
        <button type="button" :disabled="!calendarReady || pending" @click="seedCalendar">
          Seed date and time
        </button>
      </div>
      <div v-if="loadCalendar" class="calendar">
        <HaSelector
          :hass.prop="hass"
          :selector.prop="dateSelector"
          :value.prop="selectorDate"
          :disabled.prop="pending"
          label="Date selector"
          @value-changed="selectorDate = $event.detail.value"
        />
        <HaSelector
          :hass.prop="hass"
          :selector.prop="datetimeSelector"
          :value.prop="selectorTimestamp"
          :disabled.prop="pending"
          label="Datetime selector"
          @value-changed="selectorTimestamp = $event.detail.value"
        />
      </div>
      <div v-if="loadCalendar" class="calendar">
        <HaInput
          type="date"
          label="ha-input date"
          :value.prop="inputDate"
          :disabled.prop="pending"
          @input="inputDate = ($event.currentTarget as HTMLInputElement).value"
        />
        <HaInput
          type="datetime-local"
          label="ha-input datetime-local"
          :value.prop="inputTimestamp"
          :disabled.prop="pending"
          @input="inputTimestamp = ($event.currentTarget as HTMLInputElement).value"
        />
      </div>
      <div v-if="calendarReady" class="calendar direct-calendar">
        <HaDateInput
          :locale.prop="locale"
          :label.prop="russian ? 'Дата' : 'Date'"
          :value.prop="date"
          :disabled.prop="pending"
          can-clear
          @value-changed="readPart('date', $event)"
        />
        <HaTimeInput
          :locale.prop="locale"
          :label.prop="russian ? 'Время' : 'Time'"
          :value.prop="time"
          :disabled.prop="pending"
          :clearable.prop="true"
          enable-second
          @value-changed="readPart('time', $event)"
        />
      </div>
      <div class="actions">
        <HaButton type="button" :disabled.prop="pending || !!error" @click="confirm">
          {{ russian ? "Подтвердить" : "Confirm" }}
        </HaButton>
        <HaButton type="button" :disabled.prop="pending" @click="cancel">
          {{ russian ? "Отменить" : "Cancel" }}
        </HaButton>
        <button v-if="pending" type="button" @click="reject">Return server error</button>
      </div>
      <p v-if="failed" role="alert">Simulated command rejection</p>
    </form>
    <output class="probe-result" aria-live="polite">
      {{
        JSON.stringify({
          raw,
          number: number ?? null,
          date: date ?? null,
          time: time ?? null,
          timestamp: timestamp ?? null,
          inputDate,
          inputTimestamp,
          selectorDate: selectorDate ?? null,
          selectorTimestamp: selectorTimestamp ?? null,
          pending,
          confirmations,
          cancellations,
          lastEvent,
          submitted,
        })
      }}
    </output>
  </section>
</template>

<style scoped>
.experiment,
form {
  display: grid;
  gap: 12px;
}
.calendar {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14em), 1fr));
  gap: 8px;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.field {
  min-width: 0;
}
.experiment output {
  overflow-wrap: anywhere;
}
.experiment input,
.experiment select {
  max-width: 100%;
  font: inherit;
}
</style>
