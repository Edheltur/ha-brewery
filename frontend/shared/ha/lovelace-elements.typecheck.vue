<script setup lang="ts">
import type { HomeAssistant } from "../../websocket/home-assistant";

defineProps<{ hass: HomeAssistant }>();

function readNumber(event: CustomEvent<{ value: number }>) {
  return event.detail.value;
}
</script>

<template>
  <!-- @vue-expect-error -->
  <ha-button :disabled="'false'" />
  <!-- @vue-expect-error -->
  <ha-selector
    :hass.prop="hass"
    name="enabled"
    :selector.prop="{ boolean: {} }"
    :disabled.prop="false"
    :required.prop="true"
    @value-changed="readNumber"
  />
</template>
