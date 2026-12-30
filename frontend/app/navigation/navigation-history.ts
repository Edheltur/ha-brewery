import type { CardNavigation } from "./card-navigation";

const owners = new WeakSet<Document>();
const marker = "ha-brewery/navigation";

type Position = { owner: string; key: number; base: number; chain: number; scope?: string };
let nextChain = crypto.getRandomValues(new Uint32Array(1))[0]!;

export type HistoryBinding = {
  owner: string;
  scope?: string;
  restoreOffset?: number;
  disconnected?: { url: string; position: Position };
};

export function connectNavigationHistory(
  document: Document,
  navigation: CardNavigation,
  binding: HistoryBinding,
  onPosition?: () => void,
) {
  const view = document.defaultView;
  if (!view || owners.has(document)) return;
  owners.add(document);

  const { owner, scope, disconnected, restoreOffset } = binding;
  delete binding.restoreOffset;
  let coldOffset = restoreOffset;
  const { history, location } = view;
  const url = location.href;
  let traversing = false;
  let repairing = false;
  let afterRepair: { from: number; to?: number } | undefined;
  let connected = true;
  function position(state: Record<string, unknown> | null): Position | undefined {
    const value = state?.[marker] as Position | undefined;
    if (location.href === url && !state?.dialog && value?.owner === owner && value.scope === scope)
      return value;
  }

  const previous = disconnected?.url === url ? disconnected.position : undefined;
  function matchesPrevious(candidate: Position | undefined) {
    return (
      candidate &&
      previous &&
      (restoreOffset || candidate.key === navigation.state.get().key) &&
      candidate.key === previous.key &&
      candidate.chain === previous.chain &&
      candidate.base === previous.base
    );
  }

  let beneathDialog =
    history.state?.dialog && previous?.key === navigation.state.get().key ? previous : undefined;
  const direct = position(history.state);
  let current = matchesPrevious(direct) ? direct : undefined;
  if (previous) nextChain = Math.max(nextChain, previous.chain + 1);

  function checkpoint(): HistoryBinding["disconnected"] {
    const active = position(history.state);
    const own = history.state?.dialog
      ? (current ?? beneathDialog)
      : active && current?.chain === active.chain
        ? active
        : undefined;
    return own ? { url, position: own } : undefined;
  }

  function restoreParent() {
    if (!current || !coldOffset) return false;
    const distance = coldOffset;
    coldOffset = undefined;
    traversing = true;
    history.go(distance);
    return true;
  }

  const onPop = (event: PopStateEvent) => {
    traversing = false;
    const target = position(event.state);
    if (repairing) {
      repairing = false;
      const queued = afterRepair;
      afterRepair = undefined;
      if (queued && target?.key === queued.from && navigation.state.get().key === queued.from)
        queueMicrotask(() => {
          if (connected && navigation.state.get().key === queued.from) back(queued.to);
        });
    }
    if (beneathDialog && !event.state?.dialog) {
      if (matchesPrevious(target)) current = target;
      beneathDialog = undefined;
      if (restoreParent()) return;
    }
    if (!target || !current || target.chain !== current.chain || target.key === current.key) {
      if (!event.state?.dialog && target?.chain !== current?.chain) current = undefined;
      if (target && current?.key === target.key) onPosition?.();
      return;
    }

    const { entries, cursor } = navigation.state.get();
    const index = entries.findIndex(({ key }) => key === target.key);
    if (index === -1 || target.base !== current.base) {
      current = undefined;
      return;
    }
    const origin = current;
    current = target;
    if (!navigation.moveTo(target.key)) {
      current = origin;
      traversing = repairing = true;
      history.go(cursor - index);
    } else onPosition?.();
  };
  view.addEventListener("popstate", onPop);
  restoreParent();
  const unsubscribe = navigation.state.listen((next, previous) => {
    if (
      !previous ||
      next.entries === previous.entries ||
      next.cursor !== previous.cursor + 1 ||
      location.href !== url ||
      history.state?.dialog
    )
      return;

    const active = position(history.state);
    if (!current || active?.key !== previous.key || active.chain !== current.chain) {
      // The anchor is an HA entry. Keep its state when it can carry a marker.
      const state: unknown = history.state;
      if (
        state !== null &&
        (typeof state !== "object" || Object.getPrototypeOf(state) !== Object.prototype)
      )
        return;
      const old = history.state?.[marker] as Position | undefined;
      if (old && old.owner !== owner && (!scope || old.scope !== scope)) return;
      current = { owner, scope, key: previous.key, base: previous.key, chain: nextChain++ };
      history.replaceState({ ...history.state, [marker]: current }, "");
    }
    current = { ...current, key: next.key };
    history.pushState({ [marker]: current }, "");
  });

  function back(key?: number) {
    if (location.href !== url) return;
    if (history.state?.dialog) return;
    if (repairing) {
      afterRepair = { from: navigation.state.get().key, to: key };
      return;
    }
    if (traversing) return;
    const { key: currentKey, canBack, entries, cursor } = navigation.state.get();
    const target = key === undefined ? cursor - 1 : entries.findIndex((entry) => entry.key === key);
    if (target < 0 || target >= cursor) return;
    const active = position(history.state);
    if (
      canBack &&
      current?.key === currentKey &&
      active?.key === currentKey &&
      active.chain === current.chain &&
      entries[target].key >= active.base &&
      active.base !== currentKey
    ) {
      traversing = true;
      if (target === cursor - 1) history.back();
      else history.go(target - cursor);
    } else {
      navigation.moveTo(entries[target].key);
    }
  }

  return {
    checkpoint,
    back,
    disconnect() {
      if (!connected) return;
      connected = false;
      const previous = current ?? beneathDialog;
      binding.disconnected = previous ? { url, position: previous } : undefined;
      view.removeEventListener("popstate", onPop);
      unsubscribe();
      owners.delete(document);
    },
  };
}
