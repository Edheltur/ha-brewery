import type { InjectionKey } from "vue";
import type { Targets } from "./water-profile-selection";

export type WaterWriteRequest = { targets: Targets; revision: number };
export type WaterWrite = { request: WaterWriteRequest } & (
  | { phase: "sending" }
  | { phase: "interrupted" }
  | { phase: "unconfirmed" }
  | { phase: "checking"; outcome: "acknowledged" | "uncertain" | "refused" }
);

export const waterWritesKey: InjectionKey<Map<string, WaterWrite>> = Symbol("recipe water writes");
