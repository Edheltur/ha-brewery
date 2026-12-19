import { shallowRef, watch, type Ref } from "vue";
import { breweryWsError, callBreweryWS, type HomeAssistant } from "../websocket/home-assistant";
import type { CatalogEvent, Commands } from "../websocket/models.jsonschema";
import type { CatalogFailure } from "./recipe-screen-ui";

type Catalog = CatalogEvent["catalogs"][number];

function catalogList<Result>(list: (client: HomeAssistant) => Promise<Result>, empty: Result) {
  return {
    list,
    read: shallowRef(false),
    rows: shallowRef(empty),
    timeZone: shallowRef<string>(),
    loading: shallowRef(false),
    failure: shallowRef<CatalogFailure>(),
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
  const lists = { recipes, batches };
  const connected = shallowRef(false);
  const starting = shallowRef(false);
  const subscriptionFailure = shallowRef<CatalogFailure>();
  let closing: Promise<void> | undefined;
  let retry = (_catalog?: Catalog) => {};

  watch(
    [active, () => hass.value?.connection, () => Boolean(hass.value)],
    ([visible, connection, available], _, onCleanup) => {
      if (!visible || !available) return;

      let session: { ready: boolean; subscription?: Promise<() => Promise<void>> } | undefined;
      let readers: Record<Catalog, () => Promise<void>> | undefined;

      function stop() {
        const previous = session;
        session = undefined;
        readers = undefined;
        starting.value = recipes.loading.value = batches.loading.value = false;
        if (!previous?.subscription) return;
        const closed = previous.subscription.then((close) => close()).catch(() => undefined);
        if (!connection?.connected) return;
        const pending = Promise.all([closing, closed]).then(() => {
          if (closing === pending) closing = undefined;
        });
        closing = pending;
      }

      async function start() {
        const current: NonNullable<typeof session> = { ready: false };
        session = current;
        starting.value = true;
        // Hold both error results until the shared subscription retry finishes.
        let recovering = Boolean(subscriptionFailure.value);
        const failures: Partial<Record<Catalog, CatalogFailure | undefined>> = {};
        function setFailure(key: Catalog, failure: CatalogFailure | undefined) {
          if (recovering) failures[key] = failure;
          else lists[key].failure.value = failure;
        }

        function reader<Result>(key: Catalog, catalog: ReturnType<typeof catalogList<Result>>) {
          let dirty = false;
          let running = false;
          return async () => {
            dirty = true;
            if (running) return;
            running = true;
            catalog.loading.value = true;
            while (dirty && session === current) {
              dirty = false;
              const client = hass.value!;
              try {
                const rows = await catalog.list(client);
                if (session === current && !dirty) {
                  catalog.timeZone.value = client.config?.time_zone ?? "UTC";
                  catalog.rows.value = rows;
                  catalog.read.value = true;
                  setFailure(key, undefined);
                }
              } catch (error) {
                if (session !== current || dirty) continue;
                const failure = await breweryWsError(client, error);
                if (session === current && !dirty) setFailure(key, failure);
              }
            }
            if (session === current) catalog.loading.value = false;
            running = false;
          };
        }

        const currentReaders = {
          recipes: reader("recipes", recipes),
          batches: reader("batches", batches),
        };
        if (connection) {
          try {
            if (closing) await closing;
            if (session !== current) return;
            current.subscription = connection.subscribeMessage(
              (event: CatalogEvent) => {
                if (session === current && current.ready) {
                  for (const catalog of event.catalogs) void currentReaders[catalog]();
                }
              },
              { type: "brewery/catalog/subscribe" },
              { resubscribe: false },
            );
            await current.subscription;
            if (session !== current) return;
          } catch (error) {
            if (session !== current) return;
            const failure = await breweryWsError(hass.value, error);
            if (session === current) {
              stop();
              subscriptionFailure.value = failure;
            }
            return;
          }
        }
        // The first reads cover invalidations delivered before acknowledgement.
        current.ready = true;
        readers = currentReaders;
        if (!subscriptionFailure.value) starting.value = false;
        await Promise.all([currentReaders.recipes(), currentReaders.batches()]);
        if (session === current) {
          if (recovering) {
            recovering = false;
            recipes.failure.value = failures.recipes;
            batches.failure.value = failures.batches;
          }
          subscriptionFailure.value = undefined;
          starting.value = false;
        }
      }

      retry = (catalog) => {
        if (!connected.value || starting.value) return;
        if (!session) void start();
        else if (catalog && !lists[catalog].loading.value && lists[catalog].failure.value)
          void readers?.[catalog]();
      };

      function ready() {
        connected.value = true;
        if (!session) void start();
      }

      function disconnected() {
        connected.value = false;
        stop();
        subscriptionFailure.value ??= {};
      }

      connection?.addEventListener("ready", ready);
      connection?.addEventListener("disconnected", disconnected);
      onCleanup(() => {
        connection?.removeEventListener("ready", ready);
        connection?.removeEventListener("disconnected", disconnected);
        stop();
        connected.value = false;
        retry = () => {};
      });
      if (!connection || connection.connected) ready();
      else disconnected();
    },
    { flush: "sync" },
  );

  return {
    recipes,
    batches,
    connected,
    starting,
    subscriptionFailure,
    retry: (catalog?: Catalog) => retry(catalog),
  };
}
