<script setup lang="ts">
import { useTemplateRef } from "vue";
import type { HomeAssistant } from "../../websocket/home-assistant";
import PassportSession from "./passport-session.vue";
import type { HopPassport } from "./hop-passport";

withDefaults(
  defineProps<{
    hass: HomeAssistant;
    contextKey: string;
    selectedId?: string;
    writable?: boolean;
  }>(),
  { writable: true },
);
const emit = defineEmits<{ select: [passport: HopPassport | null]; close: [] }>();
const session = useTemplateRef<InstanceType<typeof PassportSession>>("session");
defineExpose({ back: () => session.value?.back() });
</script>

<template>
  <PassportSession
    ref="session"
    :key="JSON.stringify([contextKey, hass.user?.id])"
    :hass="hass"
    :selected-id="selectedId"
    :writable="writable"
    @select="emit('select', $event)"
    @close="emit('close')"
  />
</template>
