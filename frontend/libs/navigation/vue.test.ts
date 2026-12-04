// @vitest-environment happy-dom

import { createNavigation } from "@ha-brewery/navigation";
import { useStore } from "@nanostores/vue";
import { effectScope } from "vue";
import { expect, expectTypeOf, it } from "vitest";

type Screen = { name: "home" } | { name: "detail"; id: number };

const home = { name: "home" } as const;
const first = { name: "detail", id: 1 } as const;

it("delivers screen and availability changes through the Vue adapter", () => {
  const navigation = createNavigation<Screen>(home);
  const scope = effectScope();

  try {
    scope.run(() => {
      const state = useStore(navigation.state);
      expectTypeOf(state.value.screen).toEqualTypeOf<Readonly<Screen>>();
      navigation.push(first);
      expect(state.value).toMatchObject({ screen: first, canBack: true, canForward: false });
      navigation.back();
      expect(state.value).toMatchObject({ screen: home, canBack: false, canForward: true });
    });
  } finally {
    scope.stop();
  }
});
