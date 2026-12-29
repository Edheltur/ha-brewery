<script setup lang="ts">
import { useStore } from "@nanostores/vue";
import { onSet } from "nanostores";
import { computed, onMounted, onScopeDispose, useTemplateRef, watch, type Ref } from "vue";
import PassportSession from "../features/hops/passport-session.vue";
import type { HomeAssistant } from "../websocket/home-assistant";
import { useCardScroll } from "./navigation/card-scroll";
import type { CardNavigation } from "./navigation/card-navigation";

const props = defineProps<{
  client: Ref<HomeAssistant | undefined>;
  attached: Ref<boolean>;
  navigation: CardNavigation;
  back: () => void;
  panelScroll: boolean;
  scrollHost?: HTMLElement;
  inView: () => boolean;
  preview?: boolean;
  passportWrite?: { interrupted: () => boolean; mark: (interrupted: boolean) => void };
}>();
const hass = computed<HomeAssistant | undefined>((previous) => props.client.value ?? previous);
const getClient = () => props.client.value;
const active = () => props.attached.value && Boolean(getClient());
const current = useStore(props.navigation.state);
const session = useTemplateRef<InstanceType<typeof PassportSession>>("session");
const restoreScroll = useCardScroll(
  props.scrollHost,
  props.panelScroll,
  props.navigation,
  props.inView,
);
onMounted(restoreScroll);
watch(
  () => current.value.key,
  () => restoreScroll(),
  { flush: "post" },
);
watch(active, (attached) => restoreScroll(attached), { flush: "sync" });

onScopeDispose(
  onSet(props.navigation.state, ({ newValue, abort }) => {
    const before = props.navigation.state.get().screen.name;
    if (newValue.screen.name === before) return;
    if (before === "passport-editor" && !session.value?.leaveEditor()) abort();
    // Forward cannot restore a discarded passport draft.
    if (newValue.screen.name === "passport-editor" && !session.value?.editing) abort();
  }),
);

watch(
  () => current.value.screen.name,
  (name) => {
    if (name !== "passport-editor") session.value?.closeEditor();
  },
);
</script>

<template>
  <ha-card :class="['passport-card', { panel: panelScroll }]">
    <PassportSession
      v-if="hass"
      ref="session"
      class="brew-scroll-ready"
      :hass="hass"
      :is-active="active"
      :get-client="getClient"
      :writable="preview !== true"
      mode="manage"
      :write-marker="passportWrite"
      @editing="navigation.push({ name: 'passport-editor' })"
      @edited="back"
    />
  </ha-card>
</template>

<style scoped>
.passport-card {
  box-sizing: border-box;
  min-inline-size: 0;
  padding: var(--ha-space-4, 16px);
}
.panel {
  min-block-size: calc(100dvh - var(--header-height, 56px));
}
</style>
