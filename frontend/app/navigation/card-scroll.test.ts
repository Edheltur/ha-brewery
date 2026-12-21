// @vitest-environment happy-dom
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { effectScope } from "vue";
import { createCardNavigation } from "./card-navigation";
import { useCardScroll } from "./card-scroll";

function setup(cleanup: (fn: () => void) => void) {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "performance",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
  const host = document.createElement("div");
  const ready = document.createElement("div");
  ready.className = "brew-scroll-ready";
  host.append(ready);
  document.body.append(host);

  let maximum = 300;
  Object.defineProperties(host, {
    scrollHeight: { get: () => 500 + maximum },
    clientHeight: { value: 500 },
  });
  const scroll = vi.spyOn(host, "scrollTo").mockImplementation((options) => {
    host.scrollTop = Math.min(maximum, (options as ScrollToOptions).top ?? 0);
  });
  const navigation = createCardNavigation();
  navigation.setScroll(1700);
  const scope = effectScope();
  const restore = scope.run(() => useCardScroll(host, false, navigation, () => true))!;
  cleanup(() => {
    scope.stop();
    host.remove();
  });
  return {
    host,
    scroll,
    position: () => navigation.state.get().context?.scroll,
    restore,
    resize(next: number) {
      maximum = next;
      window.dispatchEvent(new Event("resize"));
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("settles an unreachable position at the current limit and ignores later expansion", async ({
  onTestFinished,
}) => {
  const view = setup(onTestFinished);
  view.restore();
  await vi.advanceTimersByTimeAsync(500);
  expect(view.position()).toBe(300);
  expect(view.host.scrollTop).toBe(300);
  expect(view.scroll).toHaveBeenCalledTimes(2);
  view.resize(1800);
  await vi.advanceTimersByTimeAsync(1500);
  expect(view.position()).toBe(300);
  expect(view.scroll).toHaveBeenCalledTimes(2);
});

it("allows delayed growth to make the exact position reachable", async ({ onTestFinished }) => {
  const view = setup(onTestFinished);
  view.restore();
  await vi.advanceTimersByTimeAsync(300);
  expect(view.position()).toBe(1700);
  expect(view.host.scrollTop).toBe(0);
  view.resize(1699);
  await vi.advanceTimersByTimeAsync(50);
  expect(view.host.scrollTop).toBe(0);
  view.resize(1800);
  await vi.advanceTimersByTimeAsync(50);
  expect(view.host.scrollTop).toBe(1700);
});

it.each(["wheel", "touchmove"])(
  "records zero when %s cancels without a scroll event",
  async (event) => {
    const view = setup(onTestFinished);
    view.restore();
    view.host.dispatchEvent(new Event(event));
    expect(view.position()).toBe(0);
    view.resize(1800);
    await vi.advanceTimersByTimeAsync(1500);
    expect(view.scroll).toHaveBeenCalledTimes(1);
    view.restore();
    expect(view.host.scrollTop).toBe(0);
  },
);

it("bounds the wait even while the height keeps changing", async ({ onTestFinished }) => {
  const view = setup(onTestFinished);
  view.restore();
  for (const height of [350, 400, 450, 500, 550]) {
    await vi.advanceTimersByTimeAsync(250);
    view.resize(height);
  }
  expect(view.position()).toBe(500);
  expect(view.host.scrollTop).toBe(500);
  await vi.advanceTimersByTimeAsync(500);
  expect(view.scroll).toHaveBeenCalledTimes(2);
});
