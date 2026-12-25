import { inject, nextTick, provide, ref, watch, type InjectionKey } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";

function readingViewport(element: HTMLElement) {
  let node: Element | null = element;
  while (node) {
    const root = node.getRootNode();
    node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (node instanceof HTMLElement && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
      return node;
    }
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function viewport(element: HTMLElement) {
  const scroller = readingViewport(element);
  const height = window.visualViewport?.height ?? document.documentElement.clientHeight;
  if (scroller === document.scrollingElement) return { scroller, top: 0, bottom: height };
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  return { scroller, top: Math.max(0, top), bottom: Math.min(top + scroller.clientHeight, height) };
}

export function readingHeight(element: HTMLElement) {
  const { top, bottom } = viewport(element);
  return bottom - top;
}

export function createBrewNotePosition() {
  return {
    opened: ref<string>(),
    referenceGroups: ref(new Set<string>()),
    top: 0,
    stage: undefined as string | undefined,
  };
}

function reading(
  state: () => BrewState | undefined,
  position: ReturnType<typeof createBrewNotePosition>,
) {
  const { opened, referenceGroups } = position;
  const triggers = new Map<string, () => HTMLElement | undefined>();
  let stageHeading: HTMLElement | undefined;
  watch(
    state,
    (snapshot) => {
      if (!snapshot) return;
      const stage = JSON.stringify([snapshot.batch_id, snapshot.stage, snapshot.stage_started_at]);
      if (position.stage !== stage) {
        opened.value = undefined;
        referenceGroups.value.clear();
        position.stage = stage;
      }
    },
    { immediate: true },
  );
  function toggle(key: string, trigger: HTMLElement) {
    referenceGroups.value.clear();
    if (opened.value === key) {
      opened.value = undefined;
    } else {
      position.top = trigger.getBoundingClientRect().top;
      opened.value = key;
    }
  }
  async function finish() {
    const trigger = opened.value ? triggers.get(opened.value)?.() : undefined;
    const previousTop = position.top;
    const stage = position.stage;
    opened.value = undefined;
    referenceGroups.value.clear();
    await nextTick();
    if (opened.value || position.stage !== stage) return;
    const target = trigger?.isConnected ? trigger : stageHeading;
    if (!target?.isConnected) return;
    const { scroller, top, bottom } = viewport(target);
    const anchor = previousTop >= top && previousTop < bottom ? previousTop : top;
    const focusTarget = target.shadowRoot?.querySelector<HTMLElement>("button") ?? target;
    focusTarget.focus({ preventScroll: true });
    scroller.scrollTop += target.getBoundingClientRect().top - anchor;
  }
  return {
    opened,
    referenceGroups,
    triggers,
    toggle,
    finish,
    setStageHeading: (heading: HTMLElement | undefined) => {
      stageHeading = heading;
    },
  };
}

const key: InjectionKey<ReturnType<typeof reading>> = Symbol("brew note reading");

export function provideBrewNoteReading(
  state: () => BrewState | undefined,
  position = createBrewNotePosition(),
) {
  const context = reading(state, position);
  provide(key, context);
  return context;
}

export function useBrewNoteReading() {
  return inject(key, undefined);
}
