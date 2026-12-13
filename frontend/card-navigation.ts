import { createNavigation } from "@ha-brewery/navigation";
import { atom, map, readonlyType } from "nanostores";
import { callBreweryWS, wsErrorCode, type HomeAssistant } from "./websocket/home-assistant";
import type { Commands } from "./websocket/models.jsonschema";

type Planning = { name: "planning"; recipeId: string; batchId?: string; reportOnOpen?: boolean };
type BrewScreen = {
  name: "brew" | "journal" | "report";
  batchId: string;
  recipeId?: string;
  recipeName?: string;
};
export type ReimportTarget = { id: string; name: string; revision: number };

type Screen =
  | { name: "catalog" }
  | { name: "import"; target?: ReimportTarget }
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
  "planning_conflict",
  "water_plan_outdated",
  "recipe_scale_outdated",
  "salt_optimization_failed",
  "invalid_planning_field",
  "invalid_planning",
]);

type RecipeAttempt =
  | { phase: "pending" | "uncertain"; name: string }
  | { phase: "failed"; name: string; error: unknown }
  | { phase: "created"; id: string };

const recipeCreateRejections = new Set<unknown>([
  "unauthorized",
  "invalid_format",
  "catalog_unavailable",
  "batch_not_found",
  "brew_not_completed",
  "invalid_recipe_name",
  "invalid_document",
  "export_failed",
]);

export function createCardNavigation() {
  const navigation = createNavigation<Screen>({ name: "catalog" });

  const deletions = map<Record<string, DeleteOutcome | undefined>>();
  const creations = new Map<number, Creation>();
  const recipeCreations = map<Record<string, RecipeAttempt | undefined>>();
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
    async function create(client: HomeAssistant, request: CreateRequest, repeat = false) {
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
    }
    return {
      state: readonlyType(state),
      create,
      repeat(client: HomeAssistant) {
        const attempt = state.get();
        if (attempt?.phase === "uncertain") return create(client, attempt.request, true);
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
    recipeCreation(batchId: string, origin: number) {
      function open() {
        const attempt = recipeCreations.get()[batchId];
        if (attempt?.phase !== "created" || navigation.state.get().key !== origin) return;
        navigation.push({ name: "recipe", id: attempt.id });
        if (navigation.state.get().key !== origin) recipeCreations.setKey(batchId, undefined);
      }

      return {
        state: readonlyType(recipeCreations),
        open,
        dismiss() {
          if (recipeCreations.get()[batchId]?.phase === "failed")
            recipeCreations.setKey(batchId, undefined);
        },
        async create(client: HomeAssistant, name: string) {
          const attempt = recipeCreations.get()[batchId];
          if (attempt && attempt.phase !== "failed") return;
          recipeCreations.setKey(batchId, { phase: "pending", name });
          let id: string;
          try {
            const result = await callBreweryWS(client, {
              type: "brewery/batches/create_recipe",
              batch_id: batchId,
              name: name.trim(),
            });
            id = result.recipe.id;
          } catch (error) {
            recipeCreations.setKey(
              batchId,
              recipeCreateRejections.has(wsErrorCode(error))
                ? { phase: "failed", name, error }
                : { phase: "uncertain", name },
            );
            return;
          }
          recipeCreations.setKey(batchId, { phase: "created", id });
          open();
        },
      };
    },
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
    openPlanning(recipeId: string, batchId?: string, reportOnOpen = false) {
      const { entries, cursor } = navigation.state.get();
      const next = entries[cursor + 1]?.screen;
      const reuseNext =
        next?.name === "planning" &&
        next.recipeId === recipeId &&
        next.batchId === batchId &&
        Boolean(next.reportOnOpen) === reportOnOpen;
      navigation.push(
        { name: "planning", recipeId, batchId, ...(reportOnOpen ? { reportOnOpen } : {}) },
        reuseNext,
      );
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

export type RecipeCreation = ReturnType<CardNavigation["recipeCreation"]>;
