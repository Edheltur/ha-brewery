import type { CardNavigation } from "./card-navigation";

const owners = new WeakSet<Document>();
const marker = "ha-brewery/navigation";

type Position = { owner: string; key: number; base: number; chain: number; scope?: string };
let nextChain = crypto.getRandomValues(new Uint32Array(1))[0]!;

export type HistoryBinding = {
  owner: string;
  scope?: string;
  disconnected?: { url: string; position: Position };
};

export function connectNavigationHistory(
  document: Document,
  navigation: CardNavigation,
  binding: HistoryBinding,
) {
  const view = document.defaultView;
  if (!view || owners.has(document)) return;
  owners.add(document);

  const { owner, scope, disconnected } = binding;
  const { history, location } = view;
  const url = location.href;
  let traversing = false;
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
      candidate.key === navigation.state.get().key &&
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

  const onPop = (event: PopStateEvent) => {
    traversing = false;
    const target = position(event.state);
    if (beneathDialog && !event.state?.dialog) {
      if (matchesPrevious(target)) current = target;
      beneathDialog = undefined;
    }
    if (!target || !current || target.chain !== current.chain || target.key === current.key) {
      if (!event.state?.dialog && target?.chain !== current?.chain) current = undefined;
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
      traversing = true;
      history.go(cursor - index);
    }
  };
  view.addEventListener("popstate", onPop);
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

  return {
    checkpoint,
    back() {
      if (location.href !== url) return;
      if (traversing || history.state?.dialog) return;
      const { key, canBack } = navigation.state.get();
      const active = position(history.state);
      if (
        canBack &&
        current?.key === key &&
        active?.key === key &&
        active.chain === current.chain &&
        active.base !== key
      ) {
        traversing = true;
        history.back();
      } else {
        navigation.back();
      }
    },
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
