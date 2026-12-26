import { createApp, h, shallowRef } from "vue";
import HopPassportPicker from "../../features/hops/hop-passport-picker.vue";
import type { HopPassport } from "../../features/hops/hop-passport";
import type { HomeAssistant } from "../../websocket/home-assistant";

export function mountPassportPicker(host: HTMLElement, hass: HomeAssistant) {
  const client = shallowRef(hass);
  const context = shallowRef("addition:1");
  const selected = shallowRef<HopPassport | null>();
  const app = createApp({
    render: () =>
      h(HopPassportPicker, {
        hass: client.value,
        contextKey: context.value,
        selectedId: selected.value?.package.id,
        onSelect: (row) => {
          selected.value = row;
        },
        onClose: () => {
          host.dataset.closed = context.value;
        },
      }),
  });
  app.mount(host);
  return { client, context, selected, dispose: () => app.unmount() };
}
