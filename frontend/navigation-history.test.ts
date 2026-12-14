// @vitest-environment happy-dom
import { onSet } from "nanostores";
import { expect, it, vi } from "vitest";
import { createCardNavigation } from "./card-navigation";
import { connectNavigationHistory } from "./navigation-history";

function setup(cleanup: (fn: () => void) => void) {
  const navigation = createCardNavigation();
  const original = history.state;
  history.replaceState({ from: "/dashboard", custom: 42 }, "");
  const push = vi.spyOn(history, "pushState").mockImplementation((state) => {
    history.replaceState(state, "");
  });
  const back = vi.spyOn(history, "back").mockImplementation(() => {});
  const go = vi.spyOn(history, "go").mockImplementation(() => {});
  const binding = { owner: "test" };
  const connect = () => connectNavigationHistory(document, navigation, binding)!;
  const adapter = connect();
  cleanup(() => {
    adapter.disconnect();
    vi.restoreAllMocks();
    history.replaceState(original, "");
  });

  function pop(state: unknown) {
    history.replaceState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  }

  return { navigation, connect, adapter, push, back, go, pop };
}

it("keeps one cursor through internal Back, browser Forward, replace and a branched push", ({
  onTestFinished,
}) => {
  const { navigation, adapter, push, back, pop } = setup(onTestFinished);
  const url = location.href;
  navigation.push({ name: "recipe", id: "stout" });
  const recipe = history.state;
  navigation.openPlanning("stout");
  const plan = history.state;

  adapter.back();
  adapter.back();
  expect(back).toHaveBeenCalledOnce();
  pop(recipe);
  expect(navigation.state.get().screen).toEqual({ name: "recipe", id: "stout" });
  pop(plan);
  navigation.replace({ name: "planning", recipeId: "stout", batchId: "batch" });
  expect(push).toHaveBeenCalledTimes(2);
  pop(recipe);
  pop(plan);
  expect(navigation.state.get().screen).toMatchObject({ batchId: "batch" });
  pop(recipe);
  navigation.push({ name: "import" });
  expect(navigation.state.get().canForward).toBe(false);
  pop(plan);
  expect(navigation.state.get().screen.name).toBe("import");
  expect(location.href).toBe(url);
});

it("leaves HA dialog and foreign entries alone and only corrects a vetoed own traversal", ({
  onTestFinished,
}) => {
  const { navigation, adapter, back, go, pop } = setup(onTestFinished);
  const replace = vi.spyOn(history, "replaceState");
  navigation.push({ name: "recipe", id: "stout" });
  const root = replace.mock.calls[0][0];
  const recipe = history.state;
  expect(root).toMatchObject({ from: "/dashboard", custom: 42 });
  const release = onSet(navigation.state, ({ abort }) => abort());
  onTestFinished(release);

  pop({ dialog: "more-info" });
  adapter.back();
  expect(back).not.toHaveBeenCalled();
  pop({ ...recipe, opensDialog: true });
  expect(go).not.toHaveBeenCalled();
  pop(root);
  expect(go).toHaveBeenCalledExactlyOnceWith(1);
  pop(recipe);
  pop({ from: "/another-view" });
  expect(go).toHaveBeenCalledOnce();
  expect(navigation.state.get().screen.name).toBe("recipe");
});

it("releases ownership and reconnects to the same entry without pushing again", ({
  onTestFinished,
}) => {
  const { navigation, connect, adapter, push, pop } = setup(onTestFinished);
  const competing = createCardNavigation();
  expect(connectNavigationHistory(document, competing, { owner: "second" })).toBeUndefined();
  navigation.push({ name: "recipe", id: "stout" });
  const recipe = history.state;
  navigation.openPlanning("stout");
  adapter.disconnect();
  const reconnected = connect();
  onTestFinished(reconnected.disconnect);
  expect(push).toHaveBeenCalledTimes(2);
  pop(recipe);
  expect(navigation.state.get().screen.name).toBe("recipe");
  expect(competing.state.get().screen.name).toBe("catalog");
});

it("does not restore an older chain after enabling history again at the same memory root", ({
  onTestFinished,
}) => {
  const { navigation, connect, adapter, pop } = setup(onTestFinished);
  navigation.push({ name: "recipe", id: "stout" });
  const oldRecipe = history.state;
  navigation.openPlanning("stout");
  adapter.disconnect();
  navigation.back();
  navigation.back();

  const reconnected = connect();
  onTestFinished(reconnected.disconnect);
  navigation.push({ name: "import" });
  const newRoot = history.state;
  pop(oldRecipe);
  expect(navigation.state.get().screen.name).toBe("import");
  expect(history.state).not.toEqual(newRoot);
});

it("reconnects beneath an HA dialog and resumes browser Back after the dialog closes", ({
  onTestFinished,
}) => {
  const { navigation, connect, adapter, go, pop } = setup(onTestFinished);
  navigation.push({ name: "recipe", id: "stout" });
  const recipe = history.state;
  navigation.openPlanning("stout");
  const plan = history.state;

  pop({ dialog: "more-info" });
  adapter.disconnect();
  const reconnected = connect();
  onTestFinished(reconnected.disconnect);
  pop(plan);
  expect(navigation.state.get().screen.name).toBe("planning");
  expect(go).not.toHaveBeenCalled();
  pop(recipe);
  expect(navigation.state.get().screen.name).toBe("recipe");
});

it("does not rebind beneath a dialog to an older chain for the same key", ({ onTestFinished }) => {
  const { navigation, connect, adapter, pop } = setup(onTestFinished);
  navigation.push({ name: "recipe", id: "stout" });
  const recipe = history.state;
  navigation.openPlanning("stout");
  const plan = history.state;

  pop({ dialog: "more-info" });
  adapter.disconnect();
  const reconnected = connect();
  onTestFinished(reconnected.disconnect);
  const marker = "ha-brewery/navigation";
  const old = (state: typeof plan) => ({
    [marker]: { ...state[marker], chain: state[marker].chain - 1 },
  });
  pop(old(plan));
  pop(old(recipe));
  expect(navigation.state.get().screen.name).toBe("planning");
});

it("does not reconnect directly to an older chain for the same recipe key", ({
  onTestFinished,
}) => {
  const { navigation, connect, adapter, pop, go } = setup(onTestFinished);
  const replace = vi.spyOn(history, "replaceState");
  navigation.push({ name: "recipe", id: "stout" });
  const oldCatalog = replace.mock.calls[0][0];
  const oldRecipe = history.state;
  navigation.openPlanning("stout");

  adapter.disconnect();
  navigation.back();
  const secondChain = connect();
  onTestFinished(secondChain.disconnect);
  replace.mockClear();
  navigation.openPlanning("stout");
  const currentRecipe = replace.mock.calls[0][0];
  const marker = "ha-brewery/navigation";
  expect(currentRecipe[marker].key).toBe(oldRecipe[marker].key);
  expect(currentRecipe[marker].chain).not.toBe(oldRecipe[marker].chain);

  pop(currentRecipe);
  expect(navigation.state.get().screen.name).toBe("recipe");
  secondChain.disconnect();
  pop(oldRecipe);
  const reconnected = connect();
  onTestFinished(reconnected.disconnect);
  pop(oldCatalog);
  expect(navigation.state.get().screen.name).toBe("recipe");
  pop({ from: "/another-view" });
  expect(go).not.toHaveBeenCalled();
});

it("starts a fresh chain on a stale marker from the same logical card but preserves another scope", ({
  onTestFinished,
}) => {
  const marker = "ha-brewery/navigation";
  const original = history.state;
  const navigation = createCardNavigation();
  const binding = { owner: "replacement", scope: "catalog-view" };
  const old = { owner: "old-instance", scope: "another-view", base: 0, key: 1, chain: 4 };
  const push = vi.spyOn(history, "pushState").mockImplementation((state) => {
    history.replaceState(state, "");
  });
  const adapter = connectNavigationHistory(document, navigation, binding)!;
  onTestFinished(() => {
    adapter.disconnect();
    vi.restoreAllMocks();
    history.replaceState(original, "");
  });

  history.replaceState({ [marker]: old, host: true }, "");
  navigation.push({ name: "recipe", id: "stout" });
  expect(push).not.toHaveBeenCalled();
  expect(history.state).toMatchObject({ [marker]: old, host: true });

  history.replaceState({ [marker]: { ...old, scope: binding.scope }, host: true }, "");
  navigation.push({ name: "recipe", id: "porter" });
  expect(push).toHaveBeenCalledOnce();
  expect(history.state[marker]).toMatchObject({ owner: binding.owner, scope: binding.scope });
});
