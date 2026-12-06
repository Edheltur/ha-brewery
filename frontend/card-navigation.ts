import { createNavigation } from "@ha-brewery/navigation";
import { atom, readonlyType } from "nanostores";
import { callBreweryWS, type HomeAssistant } from "./websocket/home-assistant";
import type { Commands } from "./websocket/models.jsonschema";

type Planning = { name: "planning"; recipeId: string; batchId?: string };
type Screen = { name: "catalog" } | { name: "import" } | { name: "recipe"; id: string } | Planning;
type CreateRequest = Commands["brewery/batches/create"]["request"];
type Attempt = { request: CreateRequest; phase: "pending" | "uncertain" };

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

  const creations = new Map<number, BatchCreation>();
  navigation.state.listen(({ entries }, previous) => {
    if (entries === previous?.entries) return;
    for (const key of creations.keys()) {
      if (!entries.some((entry) => entry.key === key)) creations.delete(key);
    }
  });

  function createOperation(key: number, screen: Planning) {
    const state = atom<Attempt | undefined>(undefined);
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
            state.set(undefined);
            throw error;
          }
          state.set({ request: original, phase: "uncertain" });
          return;
        }
        navigation.replace({ ...screen, batchId }, key);
        state.set(undefined);
      },
    };
  }

  type BatchCreation = ReturnType<typeof createOperation>;

  return {
    ...navigation,
    openPlanning(recipeId: string, batchId?: string) {
      const { entries, cursor } = navigation.state.get();
      const next = entries[cursor + 1]?.screen;
      const reuseNext =
        next?.name === "planning" && next.recipeId === recipeId && next.batchId === batchId;
      navigation.push({ name: "planning", recipeId, batchId }, reuseNext);
    },
    creation(key: number, screen: Planning) {
      let creation = creations.get(key);
      if (!creation) {
        creation = createOperation(key, screen);
        creations.set(key, creation);
      }
      return creation;
    },
  };
}

export type CardNavigation = ReturnType<typeof createCardNavigation>;
export type BatchCreation = ReturnType<CardNavigation["creation"]>;
