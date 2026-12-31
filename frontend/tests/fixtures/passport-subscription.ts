import type { HopPassport } from "../../features/hops/hop-passport";

const list = "brewery/hop_packages/list";
const subscribe = "brewery/hop_packages/subscribe";

type EventData = { packages: HopPassport[] | null; error: string | null };
type Read = (message: { type: typeof list }) => unknown;

export class PassportSubscription extends EventTarget {
  connected = true;
  read: Read = () => [];
  private packages: HopPassport[] = [];
  private subscribers = new Set<(event: EventData) => void>();

  async subscribeMessage<T>(receive: (event: T) => void, message: { type: string }) {
    if (message.type !== subscribe) return async () => {};
    const listener = (event: EventData) => receive(event as T);
    this.subscribers.add(listener);
    void this.readFor(listener, this.read);
    return async () => {
      this.subscribers.delete(listener);
    };
  }

  private async readFor(listener: (event: EventData) => void, read: Read) {
    let event: EventData;
    try {
      event = { packages: (await read({ type: list })) as HopPassport[], error: null };
    } catch (error) {
      event = {
        packages: null,
        error: (error as { code?: string })?.code ?? "unknown_error",
      };
    }
    if (this.subscribers.has(listener)) {
      if (event.packages) this.packages = event.packages;
      listener(event);
    }
  }

  publish(packages: HopPassport[] | null, error: string | null = null) {
    if (packages) this.packages = packages;
    for (const listener of this.subscribers) listener({ packages, error });
  }

  commit(row: HopPassport | null, id: unknown) {
    if (row?.package) {
      this.publish([...this.packages.filter((item) => item.package.id !== row.package.id), row]);
    } else if (typeof id === "string") {
      this.publish(this.packages.filter((item) => item.package.id !== id));
    }
  }

  setConnected(connected: boolean) {
    this.connected = connected;
    this.dispatchEvent(new Event(connected ? "ready" : "disconnected"));
  }
}
