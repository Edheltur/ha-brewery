import type { ReadableAtom } from "nanostores";
import type { HomeAssistant } from "../../websocket/home-assistant";

export type ReimportTarget = { id: string; name: string; revision: number };
type ImportAttempts = Record<string, symbol | undefined>;

export interface RecipeImportOperation {
  active: ReadableAtom<ImportAttempts>;
  pending(attempts: ImportAttempts): boolean;
  locked(): boolean;
  start(): ((uncertain: boolean, confirmed?: () => void) => void) | undefined;
}

export type DeleteOutcome =
  | { phase: "pending" | "deleted" | "uncertain" }
  | { phase: "failed"; error: unknown };

export interface CardDeletion {
  blocked(): boolean;
  state: ReadableAtom<Record<string, DeleteOutcome | undefined>>;
  key: string | undefined;
  isCurrent(): boolean;
  set(outcome?: DeleteOutcome): void;
}

export type RecipeAttempt =
  | { phase: "pending" | "uncertain"; name: string }
  | { phase: "failed"; name: string; error: unknown }
  | { phase: "created"; id: string };

export interface RecipeCreation {
  state: ReadableAtom<Record<string, RecipeAttempt | undefined>>;
  open(): void;
  dismiss(): void;
  create(client: HomeAssistant, name: string): Promise<void>;
}
