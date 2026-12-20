// @vitest-environment happy-dom

import { createApp, h, nextTick, onBeforeUnmount, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import ExpandableSection from "./expandable-section.vue";

it("replaces the editor immediately, reverses from visible height and yields to a native panel", async () => {
  const host = document.createElement("div");
  const open = ref(true);
  let unmounts = 0;
  const Editor = {
    setup() {
      onBeforeUnmount(() => unmounts++);
      return () => h("button", "Save");
    },
  };
  const app = createApp({
    render: () =>
      h(ExpandableSection, { open: open.value, animate: true, swap: true }, () =>
        open.value ? h(Editor) : h("ha-expansion-panel"),
      ),
  });
  document.body.append(host);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });

  const box = host.querySelector<HTMLElement>(".expandable-section")!;
  const content = host.querySelector<HTMLElement>(".expandable-content")!;
  const closed = host.querySelector("button")!;
  let visibleHeight = 400;
  const baseline = vi
    .spyOn(box, "getBoundingClientRect")
    .mockImplementation(() => DOMRect.fromRect({ height: visibleHeight }));
  vi.spyOn(content, "getBoundingClientRect").mockImplementation(() =>
    DOMRect.fromRect({ height: open.value ? 400 : 100 }),
  );
  const closing = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<void>();
  const animations = [
    { transitionProperty: "height", finished: closing.promise },
    { transitionProperty: "height", finished: opening.promise },
  ];
  Object.defineProperty(box, "getAnimations", {
    value: () => [animations[Number(open.value)]],
  });

  expect(box.style.height).toBe("");
  open.value = false;
  await nextTick();
  expect(unmounts).toBe(1);
  expect(closed.isConnected).toBe(false);
  await nextTick();
  expect(box.style.height).toBe("100px");

  visibleHeight = 225;
  baseline.mockImplementationOnce(() => DOMRect.fromRect({ height: visibleHeight }));
  open.value = true;
  await nextTick();
  expect(box.style.height).toBe("225px");
  await nextTick();
  expect(box.style.height).toBe("400px");
  closing.reject(new Error("reversed"));
  await nextTick();
  expect(box.style.height).toBe("400px");

  const panel = document.createElement("ha-expansion-panel");
  content.append(panel);
  panel.dispatchEvent(new CustomEvent("expanded-will-change", { bubbles: true }));
  expect(box.style.height).toBe("");
  expect(box.classList.contains("moving")).toBe(false);
  opening.resolve();
});
