import { createNavigation } from "@ha-brewery/navigation";
import { atom, map, readonlyType } from "nanostores";
import { callBreweryWS, wsErrorCode, type HomeAssistant } from "../../websocket/home-assistant";
import type {
  CardDeletion,
  DeleteOutcome,
  RecipeAttempt,
  RecipeCreation,
  RecipeImportOperation,
  ReimportTarget,
} from "../../features/catalog/write-operations";
import type {
  Attempt,
  BatchCreation,
  CreateRequest,
} from "../../features/planning/creation/batch-creation";
import type { BatchTab } from "../../features/planning/batch-tabs";

import type { CarbonationPosition } from "../../features/planning/carbonation/carbonation-navigation";

export type ScreenContext = { scroll?: number; tab?: BatchTab };

type Planning = { name: "planning"; recipeId: string; batchId?: string };
type Carbonation = Planning & {
  batchId: string;
  carbonation: CarbonationPosition;
  planningKey: number;
};
type BrewScreen = {
  name: "brew" | "journal" | "report";
  batchId: string;
  recipeId?: string;
  recipeName?: string;
};

export type Screen =
  | { name: "catalog" }
  | { name: "passport-editor" }
  | { name: "import"; target?: ReimportTarget }
  | { name: "recipe"; id: string }
  | Planning
  | Carbonation
  | BrewScreen;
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

export type WriteMarker =
  | { kind: "import" }
  | {
      kind:
        | "reimport"
        | "create-batch"
        | "create-recipe"
        | "delete-batch"
        | "delete-recipe"
        | "batch-technology"
        | "batch-carbonation";
      id: string;
    };

export function createCardNavigation(
  restored?: Parameters<typeof createNavigation<Screen, ScreenContext>>[1],
  interrupted: readonly WriteMarker[] = [],
) {
  const navigation = createNavigation<Screen, ScreenContext>({ name: "catalog" }, restored);
  let attached = true;
  const confirmations: (() => void)[] = [];
  function whenAttached(confirm: () => void) {
    if (attached) confirm();
    else confirmations.push(confirm);
  }
  const writes = atom<readonly WriteMarker[]>(interrupted);
  const needsReview = atom<readonly WriteMarker[]>(interrupted);

  const sameWrite = (left: WriteMarker, right: WriteMarker) =>
    left.kind === right.kind &&
    ("id" in left ? left.id : undefined) === ("id" in right ? right.id : undefined);
  const blocked = (marker: WriteMarker) =>
    needsReview.get().some((entry) => sameWrite(entry, marker));

  function markWrite(marker: WriteMarker, pending: boolean) {
    const current = writes.get();
    const other = current.filter((entry) => !sameWrite(entry, marker));
    if (pending === (other.length !== current.length)) return;
    writes.set(pending ? [...other, marker] : other);
  }

  function acknowledge(marker: WriteMarker) {
    if (!blocked(marker)) return;
    needsReview.set(needsReview.get().filter((entry) => !sameWrite(entry, marker)));
    markWrite(marker, false);
  }

  const importAttempts = map<Record<string, symbol | undefined>>();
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
      const marker = { kind: "create-batch", id: screen.recipeId } as const;
      if (blocked(marker)) return;
      const attempt = state.get();
      if (attempt ? attempt.phase !== "uncertain" || !repeat : repeat) return;
      const original = attempt?.request ?? request;
      state.set({ request: original, phase: "pending" });
      markWrite(marker, true);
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
          markWrite(marker, false);
          clear();
          throw error;
        }
        state.set({ request: original, phase: "uncertain" });
        return;
      }
      const confirmedWhileAttached = attached;
      whenAttached(() => {
        navigation.replace({ ...screen, batchId }, target.key, { tab: "technology", scroll: 0 });
        markWrite(marker, false);
        clear();
      });
      // Deferred confirmation clears the draft through the restored navigation lease.
      return confirmedWhileAttached;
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
    isPaused: () => !attached,
    pause() {
      attached = false;
    },
    resume() {
      attached = true;
      for (const confirm of confirmations.splice(0)) confirm();
    },
    setScroll(scroll: number) {
      navigation.updateContext((context) =>
        (context?.scroll ?? 0) === scroll ? context : { ...context, scroll },
      );
    },
    setBatchTab(tab: BatchTab) {
      const { screen } = navigation.state.get();
      if (screen.name !== "planning" || !screen.batchId) return;
      navigation.updateContext((context) => (context?.tab === tab ? context : { ...context, tab }));
    },
    writes: readonlyType(writes),
    needsReview: readonlyType(needsReview),
    acknowledge,
    importOperation(target?: ReimportTarget): RecipeImportOperation {
      const marker: WriteMarker = target ? { kind: "reimport", id: target.id } : { kind: "import" };
      const key = target ? `reimport:${target.id}` : "import";
      const locked = () => writes.get().some((entry) => sameWrite(entry, marker));
      return {
        active: readonlyType(importAttempts),
        pending: (attempts: ReturnType<typeof importAttempts.get>) => Boolean(attempts[key]),
        locked,
        start() {
          if (locked()) return;
          const token = Symbol();
          importAttempts.setKey(key, token);
          markWrite(marker, true);
          return (uncertain: boolean, confirmed?: () => void) => {
            if (importAttempts.get()[key] !== token) return;
            if (uncertain) needsReview.set([...needsReview.get(), marker]);
            else {
              whenAttached(() => {
                importAttempts.setKey(key, undefined);
                confirmed?.();
                markWrite(marker, false);
              });
              return;
            }
            importAttempts.setKey(key, undefined);
          };
        },
      };
    },
    recipeCreation(
      batchId: string,
      origin: number,
      requestOpen: (id: string, opened: () => void) => void,
    ): RecipeCreation {
      function open() {
        const attempt = recipeCreations.get()[batchId];
        if (attempt?.phase !== "created" || navigation.state.get().key !== origin) return;
        requestOpen(attempt.id, () => {
          if (recipeCreations.get()[batchId] === attempt)
            recipeCreations.setKey(batchId, undefined);
        });
      }

      return {
        state: readonlyType(recipeCreations),
        open,
        dismiss() {
          if (recipeCreations.get()[batchId]?.phase === "failed")
            recipeCreations.setKey(batchId, undefined);
        },
        async create(client: HomeAssistant, name: string) {
          const marker = { kind: "create-recipe", id: batchId } as const;
          if (blocked(marker)) return;
          const attempt = recipeCreations.get()[batchId];
          if (attempt && attempt.phase !== "failed") return;
          recipeCreations.setKey(batchId, { phase: "pending", name });
          markWrite(marker, true);
          let id: string;
          try {
            const result = await callBreweryWS(client, {
              type: "brewery/batches/create_recipe",
              batch_id: batchId,
              name: name.trim(),
            });
            id = result.recipe.id;
          } catch (error) {
            if (recipeCreateRejections.has(wsErrorCode(error))) markWrite(marker, false);
            recipeCreations.setKey(
              batchId,
              recipeCreateRejections.has(wsErrorCode(error))
                ? { phase: "failed", name, error }
                : { phase: "uncertain", name },
            );
            return;
          }
          recipeCreations.setKey(batchId, { phase: "created", id });
          whenAttached(open);
          markWrite(marker, false);
        },
      };
    },
    deletion(screen: Screen): CardDeletion {
      const key =
        screen.name === "recipe"
          ? `recipe:${screen.id}`
          : screen.name === "planning" && screen.batchId
            ? `batch:${screen.batchId}`
            : undefined;
      const marker: WriteMarker | undefined =
        screen.name === "recipe"
          ? { kind: "delete-recipe", id: screen.id }
          : screen.name === "planning" && screen.batchId
            ? { kind: "delete-batch", id: screen.batchId }
            : undefined;
      return {
        blocked: () => Boolean(marker && blocked(marker)),
        state: readonlyType(deletions),
        key,
        isCurrent: () => navigation.state.get().screen === screen,
        set(outcome?: DeleteOutcome) {
          if (key !== undefined) deletions.setKey(key, outcome);
          if (marker && outcome?.phase === "pending") markWrite(marker, true);
          if (marker && (outcome?.phase === "deleted" || !outcome)) {
            if (blocked(marker)) acknowledge(marker);
            else markWrite(marker, false);
          }
        },
      };
    },
    markCarbonation(batchId: string, pending: boolean) {
      const marker = { kind: "batch-carbonation", id: batchId } as const;
      if (pending) markWrite(marker, true);
      else
        whenAttached(() => {
          if (blocked(marker)) acknowledge(marker);
          else markWrite(marker, false);
        });
    },
    whenAttached,
    markTechnology(batchId: string, state: "pending" | "confirmed" | "uncertain") {
      const marker = { kind: "batch-technology", id: batchId } as const;
      if (state === "pending") markWrite(marker, true);
      else if (state === "uncertain") {
        if (!blocked(marker)) needsReview.set([...needsReview.get(), marker]);
      } else if (blocked(marker)) acknowledge(marker);
      else markWrite(marker, false);
    },
    openPlanning(recipeId: string, batchId?: string) {
      const { entries, cursor } = navigation.state.get();
      const next = entries[cursor + 1]?.screen;
      const reuseNext =
        next?.name === "planning" && next.recipeId === recipeId && next.batchId === batchId;
      navigation.push({ name: "planning", recipeId, batchId }, reuseNext);
    },
    creation(key: number, screen: Planning): BatchCreation {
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

export function carbonationScreen(screen: Screen) {
  return screen.name === "planning" && "carbonation" in screen ? screen : undefined;
}
