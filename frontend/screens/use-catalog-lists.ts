import { shallowRef, watch, type Ref } from "vue";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";
import type { CatalogEvent, Commands } from "../websocket/models.jsonschema";
import type { CatalogFailure } from "./recipe-screen-ui";

type Catalog = CatalogEvent["catalogs"][number];
type Load = { phase: "idle" | "loading" } | { phase: "failed"; failure: CatalogFailure };

function catalogList<Result>(list: (client: HomeAssistant) => Promise<Result>, empty: Result) {
  return {
    list,
    read: shallowRef(false),
    rows: shallowRef(empty),
    load: shallowRef<Load>({ phase: "idle" }),
  };
}

export function useCatalogLists(hass: Ref<HomeAssistant | undefined>, active: Ref<boolean>) {
  const recipes = catalogList<Commands["brewery/recipes/list"]["result"]>(
    (client) => callBreweryWS(client, { type: "brewery/recipes/list" }),
    [],
  );
  const batches = catalogList<Commands["brewery/batches/list"]["result"]>(
    (client) => callBreweryWS(client, { type: "brewery/batches/list" }),
    [],
  );
  let refresh = () => {};

  watch(
    [active, () => hass.value?.connection, () => Boolean(hass.value)],
    ([visible, connection, available], _, onCleanup) => {
      if (!visible || !available) return;

      let session: { ready: boolean; close?: () => Promise<void> } | undefined;
      let invalidate: (catalogs: Catalog[]) => void;
      const all: Catalog[] = ["recipes", "batches"];

      function stop() {
        const previous = session;
        session = undefined;
        if (previous?.close) void previous.close().catch(() => undefined);
      }

      async function start() {
        stop();
        const current = { ready: false, close: undefined as (() => Promise<void>) | undefined };
        session = current;
        recipes.load.value = { phase: "loading" };
        batches.load.value = { phase: "loading" };

        function reader<Result>(catalog: ReturnType<typeof catalogList<Result>>) {
          let dirty = false;
          let running = false;
          return async () => {
            dirty = true;
            if (running) return;
            running = true;
            catalog.load.value = { phase: "loading" };
            while (dirty && session === current) {
              dirty = false;
              const client = hass.value!;
              try {
                const rows = await catalog.list(client);
                if (session === current && !dirty) {
                  catalog.rows.value = rows;
                  catalog.read.value = true;
                  catalog.load.value = { phase: "idle" };
                }
              } catch (error) {
                if (session !== current || dirty) continue;
                const failure = await breweryWsError(client, error);
                if (session === current && !dirty)
                  catalog.load.value = { phase: "failed", failure };
              }
            }
            running = false;
          };
        }

        const readers = { recipes: reader(recipes), batches: reader(batches) };
        invalidate = (catalogs) => {
          if (current.ready && session === current)
            for (const catalog of catalogs) void readers[catalog]();
        };

        if (connection) {
          // The server registers the listener before acknowledging. The first
          // reads cover every invalidation delivered before the acknowledgement.
          const receive = (event: CatalogEvent) => {
            if (session === current) invalidate(event.catalogs);
          };
          try {
            const close = await connection.subscribeMessage(
              receive,
              { type: "brewery/catalog/subscribe" },
              { resubscribe: false },
            );
            if (session !== current) {
              void close().catch(() => undefined);
              return;
            }
            current.close = close;
          } catch (error) {
            if (session !== current) return;
            const failure = await breweryWsError(hass.value, error);
            if (session === current) {
              stop();
              failed(failure);
            }
            return;
          }
        }
        current.ready = true;
        invalidate(all);
      }

      function failed(failure: CatalogFailure) {
        recipes.load.value = { phase: "failed", failure };
        batches.load.value = { phase: "failed", failure };
      }

      function disconnected() {
        stop();
        failed({});
      }

      refresh = () => {
        if (session?.ready) invalidate(all);
        else if (!session && (!connection || connection.connected)) void start();
      };

      function ready() {
        if (!session) void start();
      }

      connection?.addEventListener("ready", ready);
      connection?.addEventListener("disconnected", disconnected);
      onCleanup(() => {
        connection?.removeEventListener("ready", ready);
        connection?.removeEventListener("disconnected", disconnected);
        stop();
        refresh = () => {};
      });
      if (!connection || connection.connected) ready();
      else disconnected();
    },
    { flush: "sync" },
  );

  return { recipes, batches, refresh: () => refresh() };
}
