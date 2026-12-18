import { onScopeDispose } from "vue";
import type { CardNavigation } from "./card-navigation";

export function useCardScroll(
  element: HTMLElement | undefined,
  navigation: CardNavigation,
  inView: () => boolean,
) {
  let stop = () => {};
  function restore(reset: boolean) {
    stop();
    const view = element?.ownerDocument.defaultView;
    if (!element || !view || !inView()) return;

    const { key, screen, context } = navigation.state.get();
    const top = context?.scroll ?? 0;
    const active = () => {
      const current = navigation.state.get();
      return element.isConnected && inView() && current.key === key && current.screen === screen;
    };
    let waiting = top > 0;
    let frame = 0;
    const listeners = new AbortController();
    const { signal } = listeners;
    const observer = new MutationObserver(schedule);
    function cancelRestore() {
      waiting = false;
      observer.disconnect();
      view!.cancelAnimationFrame(frame);
    }
    function schedule() {
      if (!waiting || frame || !active() || !element!.querySelector(".brew-scroll-ready")) return;
      // Let the inserted HA controls finish their own updates before clamping to the page height.
      frame = view!.requestAnimationFrame(() => {
        frame = view!.requestAnimationFrame(() => {
          frame = 0;
          if (!active() || !element!.querySelector(".brew-scroll-ready")) return;
          cancelRestore();
          view!.scrollTo({ top, behavior: "instant" });
        });
      });
    }
    function record() {
      if (!waiting && active()) navigation.setScroll(Math.max(0, view!.scrollY));
    }
    function onKey(event: KeyboardEvent) {
      if (
        !event.defaultPrevented &&
        !event
          .composedPath()
          .some(
            (target) =>
              target instanceof Element &&
              target.matches("input, textarea, select, button, [contenteditable], [role=button]"),
          ) &&
        ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
      )
        cancelRestore();
    }
    view.addEventListener("scroll", record, { passive: true, signal });
    view.addEventListener("wheel", cancelRestore, { passive: true, signal });
    view.addEventListener("touchmove", cancelRestore, { passive: true, signal });
    view.addEventListener("keydown", onKey, { signal });
    stop = () => {
      cancelRestore();
      listeners.abort();
    };
    if (reset) view.scrollTo({ top: 0, behavior: "instant" });
    if (waiting) {
      observer.observe(element, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class"],
      });
      schedule();
    }
  }

  // The host mounts after the first render. For a route change, wait for that render
  // so a ready marker from the outgoing screen cannot satisfy restoration.
  const unsubscribe = navigation.state.listen((next, previous) => {
    if (next.key !== previous?.key || next.screen !== previous.screen) stop();
  });
  onScopeDispose(() => {
    unsubscribe();
    stop();
  });
  return restore;
}
