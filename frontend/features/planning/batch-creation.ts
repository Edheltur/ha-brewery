import type { ReadableAtom } from "nanostores";
import type { HomeAssistant } from "../../websocket/home-assistant";
import type { Commands } from "../../websocket/models.jsonschema";

export const batchTabs = ["overview", "technology", "ingredients"] as const;
export type BatchTab = (typeof batchTabs)[number];
export type CreateRequest = Commands["brewery/batches/create"]["request"];
export type Attempt = { request: CreateRequest; phase: "pending" | "uncertain" };

export interface BatchCreation {
  state: ReadableAtom<Attempt | undefined>;
  create(client: HomeAssistant, request: CreateRequest): Promise<boolean | undefined>;
  repeat(client: HomeAssistant): Promise<boolean | undefined> | undefined;
}
