type ViewConfig = { path?: string };
type LovelaceView = HTMLElement & {
  index?: number;
  lovelace?: { config?: { views?: readonly ViewConfig[] } };
};
type LovelaceRoot = HTMLElement & { route?: { prefix?: string } };

function composedParent(element: Element): Element | null {
  const parent = element.assignedSlot ?? element.parentNode;
  return parent instanceof ShadowRoot ? parent.host : parent instanceof Element ? parent : null;
}

function ancestor(element: Element, tag: string) {
  for (let parent = composedParent(element); parent; parent = composedParent(parent)) {
    if (parent.localName === tag) return parent;
  }
  return undefined;
}

export function sameLovelaceView(card: HTMLElement, from: string, to: string) {
  if (from === to) return true;
  const view = ancestor(card, "hui-view") as LovelaceView | undefined;
  const root = view && (ancestor(view, "hui-root") as LovelaceRoot | undefined);
  const prefix = root?.route?.prefix;
  const views = view?.lovelace?.config?.views;
  const index = view?.index;
  if (prefix === undefined || !views || index === undefined || !views[index]) return false;

  // HA resolves the first matching path or index. Require an explicit match
  // on both URLs, including when a configured path itself is numeric.
  const belongs = (pathname: string) => {
    if (!pathname.startsWith(`${prefix}/`)) return false;
    const segment = pathname.slice(prefix.length + 1);
    if (!segment || segment.includes("/")) return false;
    try {
      const path = decodeURI(segment);
      if (path === "hass-unused-entities") return false;
      const numeric = Number(path);
      return (
        views.findIndex((config, position) => config.path === path || position === numeric) ===
        index
      );
    } catch {
      return false;
    }
  };
  return belongs(from) && belongs(to);
}
