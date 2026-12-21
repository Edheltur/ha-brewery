import type { InjectionKey } from "vue";

export const missingBatchRoute: InjectionKey<(batchId: string) => void> = Symbol();
