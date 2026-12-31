// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createCardNavigation } from "./card-navigation";
import { connectNavigationHistory } from "./navigation-history";
import {
  initialNavigationStack,
  openNavigationSession,
  restoredNavigation,
  sessionKey,
} from "./navigation-session";
import type { HomeAssistant } from "../../websocket/home-assistant";
import "../../brewery-card";

const key = sessionKey("brewer", "/", "brewery-card");
const historyMarker = "ha-brewery/navigation";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  sessionStorage.clear();
  history.replaceState(null, "");
  vi.unstubAllGlobals();
});

it("persists only confirmed routes and keeps keys unique after dropping a transient tail", () => {
  const session = openNavigationSession(window, key)!;
  const navigation = restoredNavigation(session);
  navigation.push({ name: "recipe", id: "stout" });
  navigation.openPlanning("stout", "batch");
  navigation.push({ name: "brew", batchId: "batch", recipeName: "do not persist" });
  navigation.push({ name: "journal", batchId: "batch" });
  navigation.back();
  session.save(navigation);
  session.release();
  const next = openNavigationSession(window, key)!;
  expect(restoredNavigation(next).state.get()).toMatchObject({
    screen: { name: "brew", batchId: "batch" },
    canForward: true,
  });
  const restored = restoredNavigation(next);
  expect(restored.state.get().screen).not.toHaveProperty("recipeName");

  restored.push({ name: "import", target: { name: "private", id: "stout", revision: 1 } });
  const transient = restored.state.get().key;
  next.save(restored);
  next.release();
  const third = openNavigationSession(window, key)!;
  const afterImport = restoredNavigation(third);
  expect(afterImport.state.get().screen.name).toBe("brew");
  afterImport.push({ name: "recipe", id: "another" });
  expect(afterImport.state.get().key).toBeGreaterThan(transient);
  third.release();
});

it("keeps open planning drafts scoped to the user, recipe and batch", () => {
  const first = openNavigationSession(window, key)!;
  const nav = restoredNavigation(first);
  const draft = { form: { numbers: { mash_water_volume: "21,125470" } } };
  first.drafts.save("stout", undefined, draft);
  first.drafts.save("stout", "batch-1", {});
  nav.push({ name: "recipe", id: "stout" });
  nav.openPlanning("stout");
  first.save(nav);
  first.release();

  const second = openNavigationSession(window, key)!;
  expect(restoredNavigation(second).state.get().screen).toEqual({
    name: "planning",
    recipeId: "stout",
  });
  expect(second.drafts.read("stout")).toEqual(draft);
  expect(second.drafts.read("porter")).toBeUndefined();
  expect(second.drafts.read("stout", "batch-1")).toEqual({});
  expect(second.drafts.read("stout", "batch-2")).toBeUndefined();
  second.drafts.save("stout", undefined);
  expect(second.drafts.read("stout")).toBeUndefined();
  expect(second.drafts.read("stout", "batch-1")).toEqual({});
  second.release();

  const other = openNavigationSession(window, sessionKey("another-user", "/", "brewery-card"))!;
  expect(other.drafts.read("stout", "batch-1")).toBeUndefined();
  other.release();
});

it("rebinds a matching browser chain after a new navigator and branches after Back", () => {
  const session = openNavigationSession(window, key)!;
  const navigation = restoredNavigation(session);
  const binding = { owner: "initial-card" };
  const push = vi.spyOn(history, "pushState").mockImplementation((state) => {
    history.replaceState(state, "");
  });
  const first = connectNavigationHistory(document, navigation, binding)!;
  const pop = (state: unknown) => {
    history.replaceState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  };
  navigation.push({ name: "recipe", id: "stout" });
  const recipe = history.state;
  navigation.openPlanning("stout", "batch");
  const batch = history.state;
  session.save(navigation, binding, first.checkpoint());
  first.disconnect();
  session.release();

  const next = openNavigationSession(window, key)!;
  const restored = restoredNavigation(next);
  const second = connectNavigationHistory(document, restored, next.restored!.history!)!;
  try {
    expect(push).toHaveBeenCalledTimes(2);
    pop(recipe);
    expect(restored.state.get().screen.name).toBe("recipe");
    pop(batch);
    expect(restored.state.get().screen.name).toBe("planning");
    pop(recipe);
    restored.push({ name: "recipe", id: "porter" });
    pop(batch);
    expect(restored.state.get().screen).toEqual({ name: "recipe", id: "porter" });
    expect(restored.state.get().canForward).toBe(false);
  } finally {
    second.disconnect();
    next.release();
  }
});

it("restores a lost create as a write marker and never resends its request", async () => {
  const session = openNavigationSession(window, key)!;
  const nav = restoredNavigation(session);
  const scope = Promise.withResolvers<never>();
  const callWS = vi.fn(() => scope.promise);
  const hass = { callWS, language: "en" };
  nav.push({ name: "recipe", id: "stout" });
  nav.openPlanning("stout");
  const { key: planKey } = nav.state.get();
  const create = nav.creation(planKey, { name: "planning", recipeId: "stout" });
  const attempt = create.create(hass, {
    recipe_id: "stout",
    planned_at: "2026-12-14T20:00:00+05:00",
    mash_water_volume: 20,
    sparge_water_volume: 0,
    sparge_water_reserve_volume: 2,
  });
  session.save(nav);
  session.release();
  expect(sessionStorage.getItem(key)).not.toContain("planned_at");
  const next = openNavigationSession(window, key)!;
  const restored = restoredNavigation(next);
  expect(restored.state.get().screen).toEqual({ name: "recipe", id: "stout" });
  expect(restored.needsReview.get()).toEqual([{ kind: "create-batch", id: "stout" }]);
  restored.openPlanning("stout");
  await restored
    .creation(restored.state.get().key, { name: "planning", recipeId: "stout" })
    .create(hass, {
      recipe_id: "stout",
      planned_at: "2026-12-15T20:00:00+05:00",
      mash_water_volume: 20,
      sparge_water_volume: 0,
      sparge_water_reserve_volume: 2,
    });
  expect(callWS).toHaveBeenCalledOnce();
  scope.reject(new Error("lost response"));
  await attempt;
  next.release();
});

it("isolates tab identities, refuses a live collision and tolerates invalid or inaccessible storage", () => {
  const first = openNavigationSession(window, key)!;
  expect(openNavigationSession(window, key)).toBeUndefined();
  const nav = createCardNavigation();
  nav.push({ name: "recipe", id: "stout" });
  first.save(nav);
  first.release();
  for (const other of [
    sessionKey("viewer", "/", "brewery-card"),
    sessionKey("brewer", "/another", "brewery-card"),
    sessionKey("brewer", "/", "brewery-current-brew-card"),
    sessionKey("brewer", "/", "brewery-card", "another"),
  ]) {
    const session = openNavigationSession(window, other)!;
    expect(restoredNavigation(session).state.get().screen.name).toBe("catalog");
    session.release();
  }

  for (const bad of ["{", '{"version":0}', '{"version":1,"entries":[],"writes":[],"cursor":2}']) {
    sessionStorage.setItem(key, bad);
    expect(openNavigationSession(window, key)).toBeUndefined();
    expect(sessionStorage.getItem(key)).toBe(bad);
  }
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  expect(openNavigationSession(window, key)).toBeUndefined();
});

type Element = HTMLElement & {
  hass: HomeAssistant;
  layout?: string;
  preview: boolean;
  setConfig(config: { navigation_history?: boolean; navigation_session_key?: string }): void;
};

it("waits for HA layout and preview, restores before any list read and isolates changed users", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("section {}")),
  );
  const session = openNavigationSession(window, key)!;
  const nav = createCardNavigation();
  nav.push({ name: "recipe", id: "stout" });
  session.save(nav);
  session.release();
  const pending = Promise.withResolvers<never>();
  const callWS = vi.fn((message: { type: string }) =>
    message.type === "brewery/recipes/get" ? pending.promise : Promise.resolve([]),
  );
  const brewer = {
    language: "en",
    user: { id: "brewer", is_admin: true },
    callWS: callWS as HomeAssistant["callWS"],
  };
  const card = document.createElement("brewery-card") as Element;
  const addListener = vi.spyOn(window, "addEventListener");
  card.setConfig({});
  document.body.append(card);
  card.hass = brewer;
  await Promise.resolve();
  expect(callWS).not.toHaveBeenCalled();
  card.layout = "panel";
  await Promise.resolve();
  expect(callWS).not.toHaveBeenCalled();
  card.preview = false;
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledExactlyOnceWith({
      type: "brewery/recipes/get",
      recipe_id: "stout",
    }),
  );
  card.hass = { ...brewer, language: "ru" };
  card.setConfig({});
  card.layout = "panel";
  card.preview = false;
  await Promise.resolve();
  expect(callWS).toHaveBeenCalledOnce();
  expect(addListener.mock.calls.filter(([name]) => name === "popstate")).toHaveLength(1);
  expect(history.state?.[historyMarker]).toBeUndefined();

  card.hass = { ...brewer, user: { id: "viewer", is_admin: false } };
  await vi.waitFor(() => expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/list" }));
  pending.reject({ code: "recipe_not_found" });
  await Promise.resolve();
  expect(JSON.parse(sessionStorage.getItem(key)!).entries[1].screen).toEqual({
    name: "recipe",
    id: "stout",
  });
});

it("keeps a configured preview out of working storage and history until HA leaves preview", async () => {
  const session = openNavigationSession(window, key)!;
  const nav = restoredNavigation(session);
  nav.push({ name: "recipe", id: "stout" });
  session.save(nav);
  session.release();
  const original = sessionStorage.getItem(key);

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("section {}")),
  );
  const pending = Promise.withResolvers<never>();
  const callWS = vi.fn((message: { type: string }) =>
    message.type === "brewery/recipes/get" ? pending.promise : Promise.resolve([]),
  ) as HomeAssistant["callWS"];
  const card = document.createElement("brewery-card") as Element;
  const access = vi.spyOn(window, "sessionStorage", "get");
  const addListener = vi.spyOn(window, "addEventListener");
  card.preview = true;
  card.hass = { language: "en", user: { id: "brewer", is_admin: true }, callWS };
  document.body.append(card);
  await vi.waitFor(() => expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/list" }));
  card.setConfig({ navigation_history: true });
  card.layout = "panel";
  await Promise.resolve();
  expect(access).not.toHaveBeenCalled();
  expect(addListener.mock.calls.filter(([name]) => name === "popstate")).toHaveLength(0);

  card.preview = false;
  await vi.waitFor(() =>
    expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/get", recipe_id: "stout" }),
  );
  expect(addListener.mock.calls.filter(([name]) => name === "popstate")).toHaveLength(1);
  access.mockRestore();
  expect(sessionStorage.getItem(key)).toBe(original);
});

it("waits for HA layout and preview before explicit History even without a user ID", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("section {}")),
  );
  const callWS = vi.fn(async () => []) as unknown as HomeAssistant["callWS"];
  const card = document.createElement("brewery-card") as Element;
  const listen = vi.spyOn(window, "addEventListener");
  const push = vi.spyOn(history, "pushState");
  const replace = vi.spyOn(history, "replaceState");
  const subscriptions = () => listen.mock.calls.filter(([name]) => name === "popstate").length;
  card.hass = { language: "en", user: { is_admin: false }, callWS };
  card.setConfig({ navigation_history: true });
  document.body.append(card);
  await vi.waitFor(() => expect(callWS).toHaveBeenCalledWith({ type: "brewery/recipes/list" }));
  expect(subscriptions()).toBe(0);
  card.layout = "panel";
  await Promise.resolve();
  expect(subscriptions()).toBe(0);
  card.preview = true;
  await Promise.resolve();
  expect(subscriptions()).toBe(0);
  expect(push).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  card.preview = false;
  await vi.waitFor(() => expect(subscriptions()).toBe(1));
});

it("settles only its own import attempt while a new instance restores its minimal marker", () => {
  const nav = createCardNavigation();
  const operation = nav.importOperation();
  const finish = operation.start()!;
  const marker = { kind: "import" } as const;
  nav.acknowledge(marker);
  expect(operation.start()).toBeUndefined();
  expect(nav.needsReview.get()).toEqual([]);
  expect(nav.writes.get()).toEqual([marker]);

  const session = openNavigationSession(window, key)!;
  session.save(nav);
  session.release();
  const restoredSession = openNavigationSession(window, key)!;
  const restored = restoredNavigation(restoredSession);
  expect(restored.needsReview.get()).toEqual([marker]);
  finish(false);
  expect(restored.writes.get()).toEqual([marker]);
  restoredSession.release();

  const finishNext = operation.start()!;
  const staleConfirmation = vi.fn();
  finish(false, staleConfirmation);
  expect(staleConfirmation).not.toHaveBeenCalled();
  expect(nav.writes.get()).toEqual([marker]);
  finishNext(true);
  expect(nav.needsReview.get()).toEqual([marker]);
  nav.acknowledge(marker);
  expect(nav.writes.get()).toEqual([]);
});

it.each([
  { form: [] },
  { form: { edits: { field: {} } } },
  { form: { edits: { field: [1] } } },
  { form: { numbers: ["23"] } },
  { form: { numbers: { field: 23 } } },
  { grain: { conditioning: 2 } },
  { grain: { selection: [1.5] } },
  { grain: { recipeRevision: "2" } },
  { anchor: "reserve" },
  { focus: false },
  { restoreVolumes: "true" },
  { scalePreview: { intent: "preview", phase: "ignored" } },
])("rejects malformed nested planning data %j without discarding the navigation session", (bad) => {
  const session = openNavigationSession(window, key)!;
  const nav = restoredNavigation(session);
  nav.push({ name: "recipe", id: "stout" });
  nav.openPlanning("stout");
  session.drafts.save("stout", undefined, {});
  session.save(nav);
  session.release();
  const draftKey = Object.keys(sessionStorage).find((key) =>
    key.startsWith("ha-brewery/planning:"),
  )!;
  sessionStorage.setItem(draftKey, JSON.stringify(bad));
  const next = openNavigationSession(window, key)!;
  expect(next.drafts.read("stout")).toBeUndefined();
  expect(restoredNavigation(next).state.get().screen).toEqual({ name: "recipe", id: "stout" });
  next.release();
});

it("restores scroll and the saved batch tab per entry without pushing browser history", () => {
  const session = openNavigationSession(window, key)!;
  const navigation = restoredNavigation(session);
  const binding = { owner: "context-card" };
  const adapter = connectNavigationHistory(document, navigation, binding)!;
  const push = vi.spyOn(history, "pushState");
  try {
    navigation.setScroll(320);
    navigation.push({ name: "recipe", id: "stout" });
    navigation.setScroll(180);
    navigation.openPlanning("stout", "batch");
    expect(navigation.state.get().context).toBeUndefined();
    navigation.setBatchTab("technology");
    navigation.setScroll(510.5);
    expect(push).toHaveBeenCalledTimes(2);
    session.save(navigation, binding, adapter.checkpoint());
  } finally {
    adapter.disconnect();
    session.release();
  }

  const next = openNavigationSession(window, key)!;
  try {
    const restored = restoredNavigation(next);
    expect(restored.state.get().context).toEqual({ tab: "technology", scroll: 510.5 });
    restored.back();
    expect(restored.state.get().context).toMatchObject({ scroll: 180 });
    restored.forward();
    expect(restored.state.get().context).toEqual({ tab: "technology", scroll: 510.5 });
    restored.openPlanning("stout", "other-batch");
    expect(restored.state.get().context).toBeUndefined();
    restored.back();
    restored.back();
    restored.back();
    expect(restored.state.get().context).toMatchObject({ scroll: 320 });
  } finally {
    next.release();
  }
});

it.each(["versioned", "legacy"] as const)(
  "keeps the %s submitted draft identity across replacement preview and focus updates",
  (format) => {
    const first = openNavigationSession(window, key)!;
    const draft = { form: { edits: { mash_water_volume: 24 } } };
    if (format === "legacy") {
      const draftKey = `ha-brewery/planning:${JSON.stringify([1, key, "water", "batch"])}`;
      sessionStorage.setItem(draftKey, JSON.stringify(draft));
    } else first.drafts.save("stout", "batch", draft);
    const clearConfirmed = first.drafts.clearOnConfirmation("stout", "batch")!;
    first.release();

    const replacement = openNavigationSession(window, key)!;
    const derived = {
      form: { edits: { mash_water_volume: 24, sparge_water_volume: 16 } },
      focus: "sparge_water_volume",
    };
    replacement.drafts.save("stout", "batch", derived, "derived");
    expect(replacement.drafts.read("stout", "batch")).toEqual(derived);
    clearConfirmed();
    expect(replacement.drafts.read("stout", "batch")).toBeUndefined();
    replacement.drafts.save("stout", "batch", derived, "derived");
    expect(replacement.drafts.read("stout", "batch")).toBeUndefined();
    replacement.release();
  },
);

it("hands off the start selection only within the retained session and its open batch", () => {
  const scope = sessionKey("start-owner", "/", "brewery-card");
  const original = openNavigationSession(window, scope)!;
  const nav = restoredNavigation(original);
  nav.openPlanning("stout", "batch-a");
  original.start.draft.value = {
    batchId: "batch-a",
    instruments: ["ph818"],
    expanded: ["ph_meter"],
  };
  original.save(nav);
  original.pause();

  const other = openNavigationSession(window, sessionKey("other-owner", "/", "brewery-card"))!;
  expect(other.start.draft.value).toBeUndefined();
  other.release();
  const replacement = openNavigationSession(window, scope)!;
  expect(replacement.start.draft.value).toEqual(original.start.draft.value);
  const next = restoredNavigation(replacement);
  next.openPlanning("stout", "batch-b");
  replacement.save(next);
  replacement.pause();
  const differentBatch = openNavigationSession(window, scope)!;
  expect(differentBatch.start.draft.value).toBeUndefined();
  differentBatch.release();
});

it.each([
  ["new", false],
  ["historical", false],
  ["existing", false],
  ["new", true],
  ["historical", true],
  ["existing", true],
] as const)(
  "restores a cold carbonation %s editor at its parent (interrupted=%s)",
  (kind, interrupted) => {
    const session = openNavigationSession(window, key)!;
    const navigation = restoredNavigation(session);
    navigation.openPlanning("stout", "batch");
    const planningKey = navigation.state.get().key;
    const batch = { name: "planning", recipeId: "stout", batchId: "batch", planningKey } as const;
    if (kind === "existing") navigation.push({ ...batch, carbonation: { sessionId: "session-b" } });
    const parent = navigation.state.get();
    navigation.push({
      ...batch,
      carbonation:
        kind === "existing"
          ? {
              sessionId: "session-b",
              editor: { kind: "fact", factKind: "temperature_reading", factId: "fact-b" },
            }
          : { editor: { kind } },
    });
    const editorKey = navigation.state.get().key;
    if (interrupted) navigation.markCarbonation(batch.batchId, true);
    const position = { owner: "initial-card", key: editorKey, base: 0, chain: 12 };
    const binding = { owner: position.owner };
    session.save(navigation, binding, { url: location.href, position });
    session.release();

    const next = openNavigationSession(window, key)!;
    try {
      const restored = restoredNavigation(next);
      expect(restored.state.get().key).toBe(parent.key);
      expect(restored.state.get().screen).toEqual(parent.screen);
      expect(restored.state.get().canForward).toBe(true);
      expect(restored.needsReview.get()).toEqual(
        interrupted ? [{ kind: "batch-carbonation", id: "batch" }] : [],
      );
      expect(next.restored?.history).toMatchObject({ restoreOffset: -1 });
      if (kind !== "existing") expect(restored.state.get().context?.tab).toBe("carbonation");
      restored.markCarbonation(batch.batchId, false);
      expect(restored.needsReview.get()).toEqual([]);
    } finally {
      next.release();
    }
  },
);

it("falls back to the batch while retaining a write marker for an invalid carbonation parent", () => {
  const session = openNavigationSession(window, key)!;
  const navigation = restoredNavigation(session);
  navigation.openPlanning("stout", "batch");
  const parent = navigation.state.get();
  navigation.push({
    name: "planning",
    recipeId: "stout",
    batchId: "batch",
    planningKey: 0,
    carbonation: { sessionId: "foreign-session" },
  });
  navigation.markCarbonation("batch", true);
  session.save(navigation);
  session.release();

  const next = openNavigationSession(window, key)!;
  try {
    const restored = restoredNavigation(next);
    expect(restored.state.get().screen).toEqual(parent.screen);
    expect(restored.state.get().canForward).toBe(false);
    expect(restored.needsReview.get()).toEqual([{ kind: "batch-carbonation", id: "batch" }]);
  } finally {
    next.release();
  }
});

it("validates and copies the explicit route independently of session restoration", () => {
  const root = { key: 0, screen: { name: "catalog" } };
  const batch = {
    key: 3,
    screen: { name: "planning" as const, recipeId: "recipe", batchId: "batch" },
    context: { tab: "overview" },
  };
  const detail = {
    key: 5,
    screen: { ...batch.screen, planningKey: 3, carbonation: { sessionId: "session" } },
  };
  const route = { entries: [root, batch, detail], cursor: 2, nextKey: 7 };
  const atParent = { ...route, cursor: 1 };
  const parent = initialNavigationStack(atParent, "brewery-card");
  expect(parent).toMatchObject(atParent);
  const fromParent = createCardNavigation(parent);
  expect(fromParent.state.get()).toMatchObject({ key: 3, canForward: true });
  fromParent.forward();
  expect(fromParent.state.get()).toMatchObject({ key: 5, screen: detail.screen });
  fromParent.back();
  expect(fromParent.state.get()).toMatchObject({ key: 3, context: { tab: "overview" } });
  const accepted = initialNavigationStack(route, "brewery-card");
  expect(accepted).toMatchObject(route);
  expect(accepted?.entries[2].screen).not.toBe(detail.screen);
  const first = createCardNavigation(accepted);
  const second = createCardNavigation(initialNavigationStack(route, "brewery-card"));
  first.back();
  expect(first.state.get()).toMatchObject({ key: 3, context: { tab: "overview" } });
  expect(second.state.get()).toMatchObject({ key: 5, canBack: true });
  first.forward();
  expect(first.state.get().key).toBe(5);
  first.back();
  first.push(detail.screen);
  expect(first.state.get().key).toBe(7);
  expect(first.writes.get()).toEqual([]);
  expect(first.needsReview.get()).toEqual([]);

  for (const invalid of [
    { ...route, entries: [] },
    { ...route, cursor: 3 },
    { ...route, nextKey: 5 },
    { ...route, entries: [root, batch, { ...detail, key: 3 }] },
    { ...route, entries: [root, batch, { ...detail, screen: { name: "unknown" } }] },
    { ...route, entries: [root, { ...batch, context: { tab: "unknown" } }, detail] },
    {
      ...route,
      entries: [root, batch, { ...detail, screen: { ...detail.screen, planningKey: 0 } }],
    },
    {
      ...route,
      entries: [
        root,
        batch,
        {
          ...detail,
          screen: {
            ...detail.screen,
            carbonation: { sessionId: "session", editor: { kind: "edit" } },
          },
        },
      ],
    },
    {
      ...route,
      entries: [root, { ...batch, screen: { name: "planning", recipeId: "draft" } }, detail],
    },
    { ...route, identity: key, writes: [{ kind: "import" }], history: { owner: "other" } },
  ]) {
    expect(initialNavigationStack(invalid, "brewery-card")).toBeUndefined();
  }
  expect(initialNavigationStack(route, "brewery-current-brew-card")).toBeUndefined();
  expect(initialNavigationStack(route, "brewery-hop-packages-card")).toBeUndefined();
  expect(
    createCardNavigation(initialNavigationStack({}, "brewery-card")).state.get().screen,
  ).toEqual({ name: "catalog" });
});
