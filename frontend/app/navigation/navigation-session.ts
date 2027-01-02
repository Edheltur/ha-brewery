import {
  createCardNavigation,
  carbonationScreen,
  type ScreenContext,
  type CardNavigation,
  type Screen,
  type WriteMarker,
} from "./card-navigation";
import { shallowRef, toRaw } from "vue";
import { batchTabs } from "../../features/planning/batch-tabs";
import { planningDrafts } from "../../features/planning/session/planning-draft";
import { createShoppingDraft, type ShoppingSession } from "../../features/recipe/shopping-draft";
import type {
  StartBrewDraft,
  StartBrewSession,
} from "../../features/planning/start/start-brew-draft";
import type { PreparationSession } from "../../features/planning/overview/preparation-draft";
import type { HistoryBinding } from "./navigation-history";

import {
  processFormCommands,
  sessionEditors,
  sessionPages,
  type CarbonationPosition,
} from "../../features/planning/carbonation/carbonation-navigation";

const factKinds = [
  "pressure_reading",
  "temperature_reading",
  "gravity_reading",
  "regulator_setting",
  "regulator_disconnected",
  "spunding_setting",
  "co2_added",
] as const;

function safeCarbonation(value: unknown): CarbonationPosition | undefined {
  const position = object(value);
  const editor = object(position?.editor);
  if (!id(position?.sessionId)) {
    if (
      position?.sessionId === undefined &&
      (editor?.kind === "new" ||
        editor?.kind === "historical" ||
        editor?.kind === "method" ||
        editor?.kind === "mode")
    )
      return { editor: { kind: editor.kind } };
    return;
  }
  const { sessionId } = position;
  if (position.editor === undefined) return { sessionId };
  const kind = [...sessionEditors, ...sessionPages].find((kind) => kind === editor?.kind);
  if (kind) return { sessionId, editor: { kind } };
  const command = processFormCommands.find((command) => command === editor?.command);
  if (editor?.kind === "transition" && command && id(editor.entryId))
    return { sessionId, editor: { kind: "transition", command, entryId: editor.entryId } };
  const factKind = factKinds.find((kind) => kind === editor?.factKind);
  if (editor?.kind === "fact" && factKind && (editor.factId === undefined || id(editor.factId)))
    return { sessionId, editor: { kind: "fact", factKind, factId: editor.factId } };
}

const version = 1;
// To-do outcomes stay in memory, scoped to the open batch and navigation identity.
type BatchSession = { shopping: ShoppingSession; preparation: PreparationSession };
const batchSessions = new WeakMap<Window, Map<string, BatchSession>>();
const owners = new WeakMap<Window, Map<string, { active: boolean; start: StartBrewSession }>>();

export function sessionKey(user: string, path: string, type: string, explicit?: string) {
  return `ha-brewery/navigation:${JSON.stringify([version, user, path, type, explicit ?? null])}`;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function safeScreen(value: unknown, hasDraft: (recipeId: string) => boolean): Screen | undefined {
  const screen = object(value);
  switch (screen?.name) {
    case "catalog":
      return { name: "catalog" };
    case "recipe":
      if (id(screen.id)) return { name: "recipe", id: screen.id };
      break;
    case "planning":
      if (id(screen.recipeId) && id(screen.batchId)) {
        const base = {
          name: "planning" as const,
          recipeId: screen.recipeId,
          batchId: screen.batchId,
        };
        const position = safeCarbonation(screen.carbonation);
        if (position && index(screen.planningKey))
          return { ...base, planningKey: screen.planningKey, carbonation: position };
        return base;
      }
      if (id(screen.recipeId) && screen.batchId === undefined && hasDraft(screen.recipeId))
        return { name: "planning", recipeId: screen.recipeId };
      break;
    case "brew":
    case "journal":
    case "report":
      if (id(screen.batchId))
        return {
          name: screen.name,
          batchId: screen.batchId,
          ...(id(screen.recipeId) ? { recipeId: screen.recipeId } : {}),
        };
  }
}

function safeContext(screen: Screen, value: unknown): ScreenContext | undefined {
  const context = object(value);
  const scroll = context?.scroll;
  const tab =
    screen.name === "planning" && screen.batchId
      ? batchTabs.find((tab) => tab === context?.tab)
      : undefined;
  const validScroll = typeof scroll === "number" && Number.isFinite(scroll) && scroll >= 0;
  if (validScroll || tab) return { scroll: validScroll ? scroll : undefined, tab };
}

function writeMarker(value: unknown): WriteMarker | undefined {
  const marker = object(value);
  switch (marker?.kind) {
    case "import":
      return { kind: "import" };
    case "batch-carbonation":
    case "batch-technology":
    case "reimport":
    case "create-batch":
    case "create-recipe":
    case "delete-batch":
    case "delete-recipe":
      if (id(marker.id)) return { kind: marker.kind, id: marker.id };
  }
}

// Compare input fields with the canonical route, without trusting caller-owned objects.
function matchesFields(value: unknown, canonical: object): boolean {
  const input = object(value);
  if (!input) return false;
  const fields = canonical as Record<string, unknown>;
  return Object.keys(input).every((key) => {
    if (!Object.hasOwn(fields, key)) return false;
    const field = fields[key];
    if (input[key] === field) return true;
    return typeof field === "object" && field !== null
      ? matchesFields(input[key], field)
      : input[key] === field;
  });
}

function validInitialScreen(screen: Screen, raw: unknown, cardType: string, offset: number) {
  if (screen.name === "catalog") return offset === 0 && matchesFields(raw, screen);
  if (cardType === "brewery-hop-packages-card") return false;
  if (
    cardType === "brewery-current-brew-card" &&
    offset === 1 &&
    screen.name !== "brew" &&
    screen.name !== "report"
  )
    return false;
  if (carbonationScreen(screen)?.carbonation.editor) return false;
  return matchesFields(raw, screen);
}

function decodeStack(
  data: Record<string, unknown> | undefined,
  hasDraft: (recipeId: string) => boolean,
  cardType?: string,
) {
  const explicit = cardType !== undefined;
  if (
    !Array.isArray(data?.entries) ||
    !index(data.cursor) ||
    data.cursor >= data.entries.length ||
    !index(data.nextKey) ||
    (explicit &&
      (data.nextKey >= Number.MAX_SAFE_INTEGER ||
        !matchesFields(data, {
          entries: data.entries,
          cursor: data.cursor,
          nextKey: data.nextKey,
        })))
  )
    return;

  const entries = [];
  let previous = -1;
  for (const value of data.entries as unknown[]) {
    const entry = object(value);
    const screen = safeScreen(entry?.screen, explicit ? () => false : () => true);
    if (!screen || !index(entry?.key) || entry.key <= previous || entry.key >= data.nextKey) return;
    const savedScreen = object(entry.screen);
    if (
      savedScreen?.name === "planning" &&
      "carbonation" in savedScreen &&
      !carbonationScreen(screen)
    )
      break;
    if (explicit && !validInitialScreen(screen, entry.screen, cardType, entries.length)) return;
    previous = entry.key;
    const context = safeContext(screen, entry.context);
    if (
      explicit &&
      (!matchesFields(entry, { key: entry.key, screen: entry.screen, context: entry.context }) ||
        (entry.context !== undefined && !matchesFields(entry.context, context ?? {})))
    )
      return;
    entries.push({ key: entry.key, screen, ...(context && { context }) });
  }
  if (entries[0]?.key !== 0 || entries[0].screen.name !== "catalog") return;

  const missingDraft = entries.findIndex(
    ({ screen }) => screen.name === "planning" && !screen.batchId && !hasDraft(screen.recipeId),
  );
  if (missingDraft >= 0) entries.length = missingDraft;
  for (const [offset, entry] of entries.entries()) {
    const nested = carbonationScreen(entry.screen);
    if (!nested) continue;
    const root = entries.findIndex(({ key }) => key === nested.planningKey);
    const parent = entries[root]?.screen;
    const previous = entries[offset - 1]?.screen;
    const previousNested = previous && carbonationScreen(previous);
    if (
      root < 0 ||
      root >= offset ||
      parent?.name !== "planning" ||
      carbonationScreen(parent) ||
      parent.batchId !== nested.batchId ||
      parent.recipeId !== nested.recipeId ||
      (nested.carbonation.sessionId && nested.carbonation.editor
        ? previousNested?.planningKey !== nested.planningKey ||
          previousNested.carbonation.sessionId !== nested.carbonation.sessionId ||
          (previousNested.carbonation.editor !== undefined &&
            !(
              previousNested.carbonation.editor.kind === "journal" &&
              nested.carbonation.editor.kind === "fact" &&
              nested.carbonation.editor.factId
            ) &&
            !(
              previousNested.carbonation.editor.kind === "equipment_history" &&
              nested.carbonation.editor.kind === "equipment"
            ))
        : root !== offset - 1 &&
          !(
            !nested.carbonation.sessionId &&
            previousNested?.planningKey === nested.planningKey &&
            !previousNested.carbonation.sessionId &&
            (previousNested.carbonation.editor?.kind === "method"
              ? nested.carbonation.editor?.kind === "mode" ||
                nested.carbonation.editor?.kind === "new"
              : previousNested.carbonation.editor?.kind === "mode" &&
                nested.carbonation.editor?.kind === "new")
          ))
    ) {
      entries.length = offset;
      break;
    }
  }
  if (explicit && entries.length !== data.entries.length) return;
  return { entries, nextKey: data.nextKey, cursor: data.cursor };
}

export function initialNavigationStack(value: unknown, cardType: string) {
  return decodeStack(object(value), () => false, cardType);
}

function decode(
  raw: string,
  identity: string,
  url: string,
  hasDraft: (recipeId: string) => boolean,
) {
  const data = object(JSON.parse(raw));
  if (data?.version !== version || data.identity !== identity || !Array.isArray(data.writes))
    return;
  const stack = decodeStack(data, hasDraft);
  if (!stack) return;
  const { entries } = stack;
  const writes = [];
  for (const value of data.writes as unknown[]) {
    const marker = writeMarker(value);
    if (!marker) return;
    writes.push(marker);
  }

  const savedCursor = Math.min(stack.cursor, entries.length - 1);
  const positionScreen = carbonationScreen(entries[savedCursor].screen);
  const cursor = !positionScreen?.carbonation.editor
    ? savedCursor
    : positionScreen.carbonation.sessionId
      ? savedCursor - 1
      : entries.findIndex(({ key }) => key === positionScreen.planningKey);
  if (cursor !== savedCursor && !carbonationScreen(entries[cursor].screen)) {
    const entry = entries[cursor];
    entries[cursor] = { ...entry, context: { ...entry.context, tab: "carbonation" as const } };
  }

  const saved = object(data.history);
  const position = object(saved?.position);
  const owner = id(saved?.owner) ? saved.owner : undefined;
  let history: HistoryBinding | undefined = owner ? { owner } : undefined;
  if (
    saved?.url === url &&
    position &&
    owner &&
    position.owner === owner &&
    position.key === entries[savedCursor].key &&
    index(position.key) &&
    index(position.base) &&
    entries.some(({ key }) => key === position.base) &&
    position.base <= entries[cursor].key &&
    index(position.chain)
  ) {
    const { key, base, chain } = position;
    history = {
      owner,
      disconnected: { url, position: { owner, key, base, chain } },
      ...(cursor === savedCursor ? {} : { restoreOffset: cursor - savedCursor }),
    };
  }
  return { stack: { ...stack, cursor }, writes, history };
}

export function openNavigationSession(view: Window, key: string) {
  let active = owners.get(view);
  if (!active) owners.set(view, (active = new Map()));
  const previous = active.get(key);
  if (previous?.active) return;

  try {
    const drafts = planningDrafts(view, key);
    const hasDraft = (id: string) => Boolean(drafts.read(id)) || drafts.hasLegacyCreation(id);
    const storage = view.sessionStorage;
    const raw = storage.getItem(key);
    const restored = raw === null ? undefined : decode(raw, key, view.location.href, hasDraft);
    if (raw !== null && !restored) return;
    const plan = restored?.stack.entries[restored.stack.cursor]?.screen;
    const draft = previous?.start.draft.value;
    // Lovelace can replace its card on reconnect. Handoff stays in memory and scoped to the open batch.
    const start: StartBrewSession = {
      draft: shallowRef<StartBrewDraft | undefined>(
        draft && plan?.name === "planning" && plan.batchId === draft.batchId ? draft : undefined,
      ),
    };
    const replacingRetained = Boolean(previous);
    const lease = { active: true, start };
    active.set(key, lease);
    let batches = batchSessions.get(view);
    if (!batches) batchSessions.set(view, (batches = new Map()));
    const savedBatch = plan?.name === "planning" ? batches.get(key) : undefined;
    let shopping = savedBatch?.shopping ?? { draft: createShoppingDraft() };
    if (replacingRetained && savedBatch) {
      const previous = shopping.draft.value;
      shopping = { draft: createShoppingDraft() };
      if (previous) shopping.draft.value = { ...structuredClone(toRaw(previous)), sending: false };
    }
    const savedPreparation = savedBatch?.preparation.draft;
    // A replaced runtime must never update the new lease through a late reply.
    const preparation: PreparationSession = {
      draft:
        savedPreparation && plan?.name === "planning" && savedPreparation.batchId === plan.batchId
          ? { ...savedPreparation, outcomes: new Map(savedPreparation.outcomes) }
          : undefined,
    };
    const batch = { shopping, preparation };
    batches.set(key, batch);
    const owned = () => lease.active && active.get(key) === lease;
    return {
      restored,
      drafts: {
        clearOnConfirmation: (...args: Parameters<typeof drafts.clearOnConfirmation>) =>
          owned() ? drafts.clearOnConfirmation(...args) : undefined,
        read: (...args: Parameters<typeof drafts.read>) =>
          owned() ? drafts.read(...args) : undefined,
        save: (...args: Parameters<typeof drafts.save>) => {
          if (owned()) drafts.save(...args);
        },
      },
      passportWrite(scope: string) {
        const marker = `${key}:passport-write:${scope}`;
        return {
          interrupted: () => {
            try {
              return owned() && storage.getItem(marker) === "1";
            } catch {
              return false;
            }
          },
          mark(interrupted: boolean) {
            if (!owned()) return;
            try {
              if (interrupted) storage.setItem(marker, "1");
              else storage.removeItem(marker);
            } catch {
              // The live runtime still guards the attempt in memory.
            }
          },
        };
      },
      shopping,
      preparation,
      start,
      save(
        navigation: CardNavigation,
        binding?: HistoryBinding,
        position?: HistoryBinding["disconnected"],
      ) {
        if (!owned()) return;
        try {
          const state = navigation.state.get();
          const entries = [];
          for (const entry of state.entries) {
            const screen = safeScreen(entry.screen, hasDraft);
            if (!screen) break;
            const context = safeContext(screen, entry.context);
            entries.push({ key: entry.key, screen, ...(context && { context }) });
          }
          const cursor = Math.min(state.cursor, entries.length - 1);
          storage.setItem(
            key,
            JSON.stringify({
              version,
              identity: key,
              entries,
              cursor,
              nextKey: navigation.nextKey(),
              writes: navigation.writes.get(),
              history: binding && {
                owner: binding.owner,
                ...(position?.position.key === entries[cursor]?.key ? position : undefined),
              },
            }),
          );
        } catch {
          // A denied or full storage area must never block card navigation.
        }
      },
      isLatest: () => active.get(key) === lease,
      pause() {
        if (!owned()) return;
        lease.active = false;
      },
      resume() {
        if (active.get(key) !== lease) return false;
        lease.active = true;
        batches.set(key, batch);
        return true;
      },
      release() {
        if (active.get(key) === lease) active.delete(key);
        lease.active = false;
      },
    };
  } catch {
    // Includes browsers that throw on access to sessionStorage itself.
  }
}

export function restoredNavigation(session: NonNullable<ReturnType<typeof openNavigationSession>>) {
  return createCardNavigation(session.restored?.stack, session.restored?.writes);
}
