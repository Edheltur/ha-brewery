import { onScopeDispose } from "vue";
import type { CardNavigation } from "./card-navigation";

export function useCardScroll(
  host: HTMLElement | undefined,
  panel: boolean,
  navigation: CardNavigation,
  inView: () => boolean,
) {
  let stop = () => {};
  function restore() {
    stop();
    const view = host?.ownerDocument.defaultView;
    const scroller = panel ? host?.ownerDocument.scrollingElement : host;
    if (!host || !view || !scroller || !inView()) return;

    const { key, screen, context } = navigation.state.get();
    const target = context?.scroll ?? 0;
    const active = () => {
      const current = navigation.state.get();
      return host.isConnected && inView() && current.key === key && current.screen === screen;
    };
    const position = () => Math.max(0, scroller.scrollTop);
    const limit = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const scrollEvents = panel ? view : host;
    const listeners = new AbortController();
    const { signal } = listeners;

    // Zero is also an entry position. Sample after our reset so a queued scroll
    // event from that reset cannot cancel the pending restore.
    scroller.scrollTo({ top: 0, behavior: "instant" });
    let baseline = position();
    let waiting = target > 0;
    let frame = 0;
    let surface: Element | null = null;
    const resize = new ResizeObserver(() => schedule());
    const render = new MutationObserver(() => {
      const ready = host.querySelector(".brew-scroll-ready");
      if (ready !== surface) {
        if (surface) resize.unobserve(surface);
        surface = ready;
        if (surface) resize.observe(surface);
      }
      schedule();
    });
    const cancelRestore = () => {
      waiting = false;
      render.disconnect();
      resize.disconnect();
      view.cancelAnimationFrame(frame);
    };

    const positionChanged = () => {
      const top = position();
      // A shrinking layout can clamp the previous position without user input.
      const moved = Math.abs(top - Math.min(baseline, limit())) > 1;
      baseline = top;
      return moved;
    };
    const record = () => {
      if (!active()) return;
      if (waiting && positionChanged()) cancelRestore();
      if (!waiting) navigation.setScroll(position());
    };
    const schedule = () => {
      if (frame || !waiting || !active() || !surface) return;
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        if (!active() || !surface?.isConnected || !surface.classList.contains("brew-scroll-ready"))
          return;
        // Check before scrolling even if the user's scroll event has not been delivered.
        if (positionChanged()) {
          cancelRestore();
          record();
        } else if (limit() + 1 >= target) {
          cancelRestore();
          scroller.scrollTo({ top: target, behavior: "instant" });
          record();
        }
      });
    };

    scrollEvents.addEventListener("scroll", record, { passive: true, signal });
    scrollEvents.addEventListener("wheel", cancelRestore, { passive: true, signal });
    scrollEvents.addEventListener("touchmove", cancelRestore, { passive: true, signal });
    view.addEventListener("resize", schedule, { signal });
    stop = () => {
      cancelRestore();
      listeners.abort();
    };
    if (waiting) {
      surface = host.querySelector(".brew-scroll-ready");
      render.observe(host, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class"],
      });
      resize.observe(host);
      if (surface) resize.observe(surface);
      schedule();
    }
  }

  const unsubscribe = navigation.state.listen((next, previous) => {
    if (next.key !== previous?.key || next.screen !== previous.screen) stop();
  });
  onScopeDispose(() => {
    unsubscribe();
    stop();
  });
  return restore;
}
