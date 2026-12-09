import { createNavigation } from "@ha-brewery/navigation";
import { atom, map, readonlyType } from "nanostores";
import { callBreweryWS, type HomeAssistant } from "./websocket/home-assistant";
import type { Commands } from "./websocket/models.jsonschema";

type Planning = { name: "planning"; recipeId: string; batchId?: string };
type BrewScreen = { name: "brew" | "journal"; batchId: string };
type Screen =
  | { name: "catalog" }
  | { name: "import" }
  | { name: "recipe"; id: string }
  | Planning
  | BrewScreen;
type CreateRequest = Commands["brewery/batches/create"]["request"];
type Attempt = { request: CreateRequest; phase: "pending" | "uncertain" };

export type DeleteOutcome =
  | { phase: "pending" | "deleted" | "uncertain" }
  | { phase: "failed"; error: unknown };

const createRejections = new Set([
  "unauthorized",
  "invalid_format",
  "planning_unavailable",
  "recipe_not_found",
  "unsupported_mash",
  "invalid_planning_field",
  "invalid_planning",
]);

export function createCardNavigation() {
  const navigation = createNavigation<Screen>({ name: "catalog" });

  const deletions = map<Record<string, DeleteOutcome | undefined>>();
  const creations = new Map<number, Creation>();
  navigation.state.listen(({ entries }, previous) => {
    if (entries === previous?.entries) return;
    for (const [key, creation] of creations) {
      if (!creation.operation.state.get() && !entries.some((entry) => entry.key === key))
        creations.delete(key);
    }
  });

  function createOperation(target: { key: number }, screen: Planning) {
    const state = atom<Attempt | undefined>(undefined);
    function clear() {
      state.set(undefined);
      if (!navigation.state.get().entries.some((entry) => entry.key === target.key))
        creations.delete(target.key);
    }
    return {
      state: readonlyType(state),
      async create(client: HomeAssistant, request: CreateRequest, repeat = false) {
        const attempt = state.get();
        if (attempt ? attempt.phase !== "uncertain" || !repeat : repeat) return;
        const original = attempt?.request ?? request;
        state.set({ request: original, phase: "pending" });
        let batchId: string;
        try {
          const result = await callBreweryWS(client, {
            type: "brewery/batches/create",
            ...original,
          });
          batchId = result.batch.id;
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "code" in error &&
            typeof error.code === "string" &&
            createRejections.has(error.code)
          ) {
            clear();
            throw error;
          }
          state.set({ request: original, phase: "uncertain" });
          return;
        }
        navigation.replace({ ...screen, batchId }, target.key);
        clear();
      },
    };
  }

  type Creation = {
    target: { key: number };
    recipeId: string;
    operation: ReturnType<typeof createOperation>;
  };

  return {
    ...navigation,
    deletion(screen: Screen) {
      const key =
        screen.name === "recipe"
          ? `recipe:${screen.id}`
          : screen.name === "planning" && screen.batchId
            ? `batch:${screen.batchId}`
            : undefined;
      return {
        state: readonlyType(deletions),
        key,
        isCurrent: () => navigation.state.get().screen === screen,
        set(outcome?: DeleteOutcome) {
          if (key !== undefined) deletions.setKey(key, outcome);
        },
      };
    },
    openPlanning(recipeId: string, batchId?: string) {
      const { entries, cursor } = navigation.state.get();
      const next = entries[cursor + 1]?.screen;
      const reuseNext =
        next?.name === "planning" && next.recipeId === recipeId && next.batchId === batchId;
      navigation.push({ name: "planning", recipeId, batchId }, reuseNext);
    },
    creation(key: number, screen: Planning) {
      const existing = creations.get(key);
      if (existing) return existing.operation;
      if (!screen.batchId) {
        const entries = navigation.state.get().entries;
        for (const creation of creations.values()) {
          if (
            creation.recipeId === screen.recipeId &&
            creation.operation.state.get() &&
            !entries.some((entry) => entry.key === creation.target.key)
          ) {
            // The same attempt now belongs to the reopened plan.
            creations.delete(creation.target.key);
            creation.target.key = key;
            creations.set(key, creation);
            return creation.operation;
          }
        }
      }

      const target = { key };
      const creation: Creation = {
        target,
        recipeId: screen.recipeId,
        operation: createOperation(target, screen),
      };
      creations.set(key, creation);
      return creation.operation;
    },
  };
}

export type CardNavigation = ReturnType<typeof createCardNavigation>;
export type BatchCreation = ReturnType<CardNavigation["creation"]>;

export type CardDeletion = ReturnType<CardNavigation["deletion"]>;
