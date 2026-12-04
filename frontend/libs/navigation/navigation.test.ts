import { createNavigation } from "@ha-brewery/navigation";
import { onSet } from "nanostores";
import { describe, expect, it, vi } from "vitest";

type Screen = { name: "home" } | { name: "detail"; id: number };

const home = { name: "home" } as const;
const first = { name: "detail", id: 1 } as const;
const second = { name: "detail", id: 2 } as const;

describe("screen navigation", () => {
  it("reports the initial state and leaves stack boundaries unchanged", () => {
    const navigation = createNavigation<Screen>(home);
    const listener = vi.fn();
    const unsubscribe = navigation.state.listen(listener);

    expect(navigation.state.get()).toMatchObject({
      screen: home,
      canBack: false,
      canForward: false,
    });
    navigation.back();
    navigation.forward();

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("replaces the current entry while preserving forward history", () => {
    const navigation = createNavigation<Screen>(home);
    navigation.push(first);
    navigation.back();
    navigation.replace(second);

    expect(navigation.state.get()).toMatchObject({
      screen: second,
      canBack: false,
      canForward: true,
    });
    navigation.forward();
    expect(navigation.state.get()).toMatchObject({
      screen: first,
      canBack: true,
      canForward: false,
    });
    navigation.back();
    expect(navigation.state.get().screen).toEqual(second);
  });

  it("discards forward history on a new push after going back", () => {
    const navigation = createNavigation<Screen>(home);
    navigation.push(first);
    navigation.back();
    navigation.push(second);

    expect(navigation.state.get()).toMatchObject({
      screen: second,
      canBack: true,
      canForward: false,
    });
    navigation.back();
    navigation.forward();
    expect(navigation.state.get().screen).toEqual(second);
  });

  it("preserves the whole snapshot and both directions of history when a transition is vetoed", () => {
    const navigation = createNavigation<Screen>(home);
    navigation.push(first);
    navigation.back();
    const previous = navigation.state.get();
    const listener = vi.fn();
    const unsubscribe = navigation.state.listen(listener);
    const removeGuard = onSet(navigation.state, ({ newValue, abort }) => {
      if (newValue.screen.name === "detail") abort();
    });

    navigation.push(second);
    navigation.forward();

    expect(navigation.state.get()).toBe(previous);
    expect(listener).not.toHaveBeenCalled();
    removeGuard();

    navigation.forward();
    expect(navigation.state.get()).toMatchObject({
      screen: first,
      canBack: true,
      canForward: false,
    });
    navigation.back();
    expect(navigation.state.get().screen).toEqual(home);
    unsubscribe();
  });

  it("keeps navigation instances independent", () => {
    const navigation = createNavigation<Screen>(home);
    const other = createNavigation<Screen>(home);

    navigation.push(first);

    expect(other.state.get()).toMatchObject({ screen: home, canBack: false, canForward: false });
  });
});
