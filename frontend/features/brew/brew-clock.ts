import { inject, provide, ref, watch, type InjectionKey, type Ref } from "vue";
import type { BrewState } from "../../websocket/models.jsonschema";

const clock: InjectionKey<Readonly<Ref<number | undefined>>> = Symbol();

export function provideBrewClock(state: Ref<BrewState | undefined>, live: Ref<boolean>) {
  const elapsed = ref<number>();
  provide(clock, elapsed);
  watch(
    [state, live],
    ([snapshot, connected], _, onCleanup) => {
      const seconds = snapshot?.journal.at(-1)?.duration_seconds;
      elapsed.value = seconds ?? undefined;
      if (!connected || seconds == null) return;
      const received = performance.now();
      const timer = setInterval(() => {
        elapsed.value = seconds + (performance.now() - received) / 1000;
      }, 1000);
      onCleanup(() => clearInterval(timer));
    },
    { immediate: true },
  );
}

export function useBrewClock() {
  return inject(clock, undefined);
}
