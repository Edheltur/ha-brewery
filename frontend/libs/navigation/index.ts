import { atom, readonlyType } from "nanostores";

type Entry<Screen, Context> = {
  readonly key: number;
  readonly screen: Readonly<Screen>;
  readonly context?: Readonly<Context>;
};

function snapshot<Screen, Context>(entries: readonly Entry<Screen, Context>[], cursor: number) {
  const { key, screen, context } = entries[cursor];
  return {
    entries,
    cursor,
    key,
    screen,
    context,
    canBack: cursor > 0,
    canForward: cursor < entries.length - 1,
  } as const;
}

export function createNavigation<Screen extends object, Context extends object = object>(
  initialScreen: Screen,
  restored?: { entries: readonly Entry<Screen, Context>[]; cursor: number; nextKey: number },
) {
  let nextKey = restored?.nextKey ?? 1;
  const state = atom(
    snapshot(restored?.entries ?? [{ key: 0, screen: initialScreen }], restored?.cursor ?? 0),
  );

  function moveTo(key: number) {
    const { entries, cursor } = state.get();
    const target = entries.findIndex((entry) => entry.key === key);
    if (target !== -1 && target !== cursor) state.set(snapshot(entries, target));
    return state.get().key === key;
  }

  return {
    state: readonlyType(state),
    nextKey: () => nextKey,
    push(screen: Screen, reuseNext = false) {
      const { entries, cursor } = state.get();
      const entry = { key: (reuseNext && entries[cursor + 1]?.key) || nextKey++, screen };
      state.set(snapshot([...entries.slice(0, cursor + 1), entry], cursor + 1));
    },
    replace(screen: Screen, key = state.get().key, preserveContext: boolean | Context = false) {
      const { entries, cursor } = state.get();
      const index = entries.findIndex((entry) => entry.key === key);
      if (index === -1) return;
      const context =
        typeof preserveContext === "boolean"
          ? preserveContext
            ? entries[index].context
            : undefined
          : preserveContext;
      state.set(snapshot(entries.with(index, { key, screen, context }), cursor));
    },
    updateContext(update: (previous: Readonly<Context> | undefined) => Context | undefined) {
      const { entries, cursor } = state.get();
      const entry = entries[cursor];
      const context = update(entry.context);
      if (context === entry.context) return;
      state.set(snapshot(entries.with(cursor, { ...entry, context }), cursor));
    },
    moveTo,
    back() {
      const { entries, cursor, canBack } = state.get();
      if (canBack) moveTo(entries[cursor - 1].key);
    },
    forward() {
      const { entries, cursor, canForward } = state.get();
      if (canForward) moveTo(entries[cursor + 1].key);
    },
  };
}
