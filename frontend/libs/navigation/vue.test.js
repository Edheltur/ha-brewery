// @vitest-environment happy-dom

// The adapter’s useVModel declarations fail strict checking with TypeScript 7.1.
import { createNavigation } from "@ha-brewery/navigation";
import { useStore } from "@nanostores/vue";
import { effectScope } from "vue";
import { expect, it } from "vitest";

const home = { name: "home" };
const first = { name: "detail", id: 1 };

it("delivers screen and availability changes through the Vue adapter", () => {
  const navigation = createNavigation(home);
  const scope = effectScope();
  const state = scope.run(() => useStore(navigation.state));

  try {
    navigation.push(first);
    expect(state.value).toMatchObject({ screen: first, canBack: true, canForward: false });
    navigation.back();
    expect(state.value).toMatchObject({ screen: home, canBack: false, canForward: true });
  } finally {
    scope.stop();
  }
});
