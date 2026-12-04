import { atom, readonlyType } from "nanostores";

type NavigationState<Screen> = {
  readonly screen: Readonly<Screen>;
  readonly canBack: boolean;
  readonly canForward: boolean;
};

function snapshot<Screen>(stack: readonly Screen[], cursor: number) {
  return {
    stack,
    cursor,
    screen: stack[cursor],
    canBack: cursor > 0,
    canForward: cursor < stack.length - 1,
  };
}

export function createNavigation<Screen extends object>(initialScreen: Screen) {
  const state = atom(snapshot([initialScreen], 0));

  return {
    state: readonlyType<NavigationState<Screen>>(state),
    push(screen: Screen) {
      const { stack, cursor } = state.get();
      state.set(snapshot([...stack.slice(0, cursor + 1), screen], cursor + 1));
    },
    replace(screen: Screen) {
      const { stack, cursor } = state.get();
      state.set(snapshot(stack.with(cursor, screen), cursor));
    },
    back() {
      const { stack, cursor, canBack } = state.get();
      if (canBack) state.set(snapshot(stack, cursor - 1));
    },
    forward() {
      const { stack, cursor, canForward } = state.get();
      if (canForward) state.set(snapshot(stack, cursor + 1));
    },
  };
}
