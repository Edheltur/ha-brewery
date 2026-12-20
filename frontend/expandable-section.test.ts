// @vitest-environment happy-dom

import { createApp, h, nextTick, onBeforeUnmount, ref } from "vue";
import { expect, it, onTestFinished } from "vitest";
import ExpandableSection from "./expandable-section.vue";

it("unmounts closed controls immediately and reopens without retaining the old DOM", async () => {
  const host = document.createElement("div");
  const open = ref(true);
  const animate = ref(false);
  let unmounts = 0;
  const Editor = {
    setup() {
      onBeforeUnmount(() => unmounts++);
      return () => h("button", "Save");
    },
  };
  const app = createApp({
    render: () =>
      h(ExpandableSection, { open: open.value, animate: animate.value }, () => h(Editor)),
  });
  document.body.append(host);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });

  const section = host.querySelector<HTMLElement>(".expandable-section")!;
  const closed = host.querySelector<HTMLElement>(".expandable-content")!;
  expect(section.classList.contains("moving")).toBe(false);
  const transition = Promise.withResolvers<void>();
  Object.defineProperty(section, "getAnimations", {
    value: () => [{ transitionProperty: "grid-template-rows", finished: transition.promise }],
  });

  animate.value = true;
  open.value = false;
  await nextTick();
  expect(unmounts).toBe(1);
  expect(closed.isConnected).toBe(true);
  expect(closed.inert).toBe(true);
  expect(closed.getAttribute("aria-hidden")).toBe("true");

  open.value = true;
  await nextTick();
  expect(closed.isConnected).toBe(false);
  expect(host.querySelector<HTMLElement>(".expandable-content")?.inert).toBe(false);

  transition.resolve();
  await nextTick();
  await nextTick();
  animate.value = false;
  open.value = false;
  await nextTick();
  expect(unmounts).toBe(2);
  expect(host.querySelector("button")).toBeNull();
});
