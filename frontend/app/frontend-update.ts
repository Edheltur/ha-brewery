import { version as frontendVersion } from "../../custom_components/brewery/manifest.json";
import type { HomeAssistant } from "../websocket/home-assistant";

const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

function versionParts(value: unknown) {
  const match = typeof value === "string" ? semver.exec(value) : null;
  if (!match || match[0] !== value) return undefined;
  const prerelease = match[4]?.split(".");
  if (prerelease?.some((part) => /^0\d+$/.test(part))) return undefined;
  const release = match.slice(1, 4);
  return { release, prerelease, key: release.join(".") + (match[4] ? `-${match[4]}` : "") };
}

function compareIdentifier(a: string, b: string) {
  if (a === b) return 0;
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (aNumeric && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : 1;
}

export function newerVersion(backend: unknown, frontend: unknown): string | undefined {
  const target = versionParts(backend);
  const loaded = versionParts(frontend);
  if (!target || !loaded) return undefined;
  for (const [index, identifier] of target.release.entries()) {
    const order = compareIdentifier(identifier, loaded.release[index]);
    if (order) return order > 0 ? target.key : undefined;
  }
  if (!target.prerelease || !loaded.prerelease) {
    return !target.prerelease && loaded.prerelease ? target.key : undefined;
  }
  for (const [index, identifier] of target.prerelease.entries()) {
    const previous = loaded.prerelease[index];
    if (previous === undefined) return target.key;
    const order = compareIdentifier(identifier, previous);
    if (order) return order > 0 ? target.key : undefined;
  }
  return undefined;
}

type Connection = NonNullable<HomeAssistant["connection"]>;

const connections = new WeakMap<Connection, { retain(isCurrent: () => boolean): () => void }>();

type ManifestConnection = Connection & {
  sendMessagePromise(message: { type: "manifest/get"; integration: "brewery" }): Promise<{
    domain?: unknown;
    version?: unknown;
  }>;
};

function canReadManifest(connection: Connection): connection is ManifestConnection {
  return "sendMessagePromise" in connection && typeof connection.sendMessagePromise === "function";
}

export function watchFrontendUpdate(
  view: Window,
  connection: Connection,
  isCurrent: () => boolean,
) {
  if (!canReadManifest(connection)) return undefined;
  const existing = connections.get(connection);
  if (existing) return existing.retain(isCurrent);

  const consumers = new Set<() => boolean>();
  const hasCurrentConsumer = () => [...consumers].some((current) => current());
  let generation = 0;
  const invalidate = () => {
    generation++;
  };
  const check = async () => {
    if (!hasCurrentConsumer()) return;
    const request = ++generation;
    try {
      const manifest = await connection.sendMessagePromise({
        type: "manifest/get",
        integration: "brewery",
      });
      if (request !== generation || !connection.connected || manifest?.domain !== "brewery") return;
      const target = newerVersion(manifest.version, frontendVersion);
      if (!target || !hasCurrentConsumer()) return;

      // Persist before reload: a stale resource may load this same build again.
      const key = `brewery:frontend-reload:${target}`;
      if (view.sessionStorage.getItem(key) !== null) return;
      view.sessionStorage.setItem(key, "1");
      view.location.reload();
    } catch {
      // The next ready event or opening can retry. If storage is unavailable,
      // skip reload because the next document could not detect this attempt.
    }
  };
  const retain = (current: () => boolean) => {
    const hadCurrentConsumer = hasCurrentConsumer();
    consumers.add(current);
    if (!hadCurrentConsumer && connection.connected && current()) void check();
    return () => {
      if (!consumers.delete(current) || consumers.size) return;
      invalidate();
      connection.removeEventListener("ready", check);
      connection.removeEventListener("disconnected", invalidate);
      connections.delete(connection);
    };
  };
  connections.set(connection, { retain });
  connection.addEventListener("ready", check);
  connection.addEventListener("disconnected", invalidate);
  return retain(isCurrent);
}
