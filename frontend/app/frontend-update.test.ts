import { expect, it, vi } from "vitest";
import { version } from "../../custom_components/brewery/manifest.json";
import { newerVersion, watchFrontendUpdate } from "./frontend-update";

it.each([
  ["0.10.0", "0.9.9", "0.10.0"],
  ["1.0.0", "1.0.0-rc.2", "1.0.0"],
  ["1.0.0-rc.10+build.2", "1.0.0-rc.2", "1.0.0-rc.10"],
  ["1.0.0-rc.a", "1.0.0-rc.2", "1.0.0-rc.a"],
  ["1.0.0-rc.2.1", "1.0.0-rc.2", "1.0.0-rc.2.1"],
  ["1.0.0-alpha", "1.0.0-beta", undefined],
  ["1.0.0-rc.2", "1.0.0", undefined],
  ["1.0.0+build.2", "1.0.0+build.1", undefined],
  ["1.0.0-rc.02", "0.9.0", undefined],
  ["01.1.0", "0.9.0", undefined],
  ["1.1.0\n", "0.9.0", undefined],
  [undefined, "0.9.0", undefined],
])("compares backend %s with build %s", (backend, build, expected) => {
  expect(newerVersion(backend, build)).toBe(expected);
});

function fixture() {
  const values = new Map<string, string>();
  const reload = vi.fn();
  const view = {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
    location: { reload },
  } as unknown as Window;
  const callWS = vi.fn<() => Promise<unknown>>();
  const connection = Object.assign(new EventTarget(), {
    connected: true,
    subscribeMessage: vi.fn(),
    sendMessagePromise: callWS,
  });
  const subscribe = (isCurrent = () => true) => watchFrontendUpdate(view, connection, isCurrent)!;
  const event = (type: "ready" | "disconnected") => {
    connection.connected = type === "ready";
    connection.dispatchEvent(new Event(type));
  };
  return { reload, view, callWS, subscribe, event };
}

it("shares the check and suppresses retries for the same target across remounts", async () => {
  const { reload, callWS, subscribe, event } = fixture();
  callWS.mockResolvedValue({ domain: "brewery", version: "999999.0.0" });
  const stopCatalog = subscribe();
  const stopCurrent = subscribe();
  await Promise.resolve();
  expect(callWS).toHaveBeenCalledExactlyOnceWith({ type: "manifest/get", integration: "brewery" });
  expect(reload).toHaveBeenCalledTimes(1);

  stopCatalog();
  stopCurrent();
  const stopRemounted = subscribe();
  await Promise.resolve();
  expect(reload).toHaveBeenCalledTimes(1);

  callWS.mockResolvedValue({ domain: "brewery", version: "999999.0.1" });
  event("disconnected");
  event("ready");
  await Promise.resolve();
  expect(reload).toHaveBeenCalledTimes(2);
  stopRemounted();
});

it("ignores failed, equal, older, malformed and stale replies", async () => {
  const { reload, callWS, subscribe, event } = fixture();
  callWS.mockRejectedValueOnce(new Error("offline"));
  const stop = subscribe();
  await Promise.resolve();
  for (const candidate of [version, "0.0.0", "unknown", undefined]) {
    callWS.mockResolvedValue({ domain: "brewery", version: candidate });
    event("ready");
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
  }

  const late = Promise.withResolvers<unknown>();
  callWS.mockReturnValue(late.promise);
  event("ready");
  event("disconnected");
  late.resolve({ domain: "brewery", version: "999999.0.0" });
  await Promise.resolve();
  expect(reload).not.toHaveBeenCalled();

  const afterDetach = Promise.withResolvers<unknown>();
  callWS.mockReturnValue(afterDetach.promise);
  event("ready");
  stop();
  afterDetach.resolve({ domain: "brewery", version: "999999.0.0" });
  await Promise.resolve();
  expect(reload).not.toHaveBeenCalled();
});

it("fails closed if the page cannot remember the attempt", async () => {
  const { reload, view, callWS, subscribe } = fixture();
  vi.spyOn(view.sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("storage disabled");
  });
  callWS.mockResolvedValue({ domain: "brewery", version: "999999.0.0" });
  const stop = subscribe();
  await Promise.resolve();
  expect(reload).not.toHaveBeenCalled();
  stop();
});

it("waits for a current consumer before spending an attempt", async () => {
  const { reload, view, callWS, subscribe } = fixture();
  const late = Promise.withResolvers<unknown>();
  callWS.mockReturnValueOnce(late.promise);
  let onView = true;
  const stopCatalog = subscribe(() => onView);
  const stopCurrent = subscribe(() => onView);
  onView = false;
  late.resolve({ domain: "brewery", version: "999999.0.0" });
  await Promise.resolve();
  expect(reload).not.toHaveBeenCalled();
  expect(view.sessionStorage.getItem("brewery:frontend-reload:999999.0.0")).toBeNull();
  stopCatalog();
  stopCurrent();

  callWS.mockResolvedValue({ domain: "brewery", version: "999999.0.0" });
  const stopInactive = subscribe(() => false);
  const stopReturning = subscribe();
  await Promise.resolve();
  expect(callWS).toHaveBeenCalledTimes(2);
  expect(reload).toHaveBeenCalledOnce();
  stopInactive();
  stopReturning();
});
