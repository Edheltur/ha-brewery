import type { Commands } from "./models.jsonschema";

export interface HomeAssistant {
  language: string;
  localize?(key: string): string | undefined;
  config?: { time_zone: string };
  devices?: Readonly<Record<string, unknown>>;
  entities?: Readonly<Record<string, unknown>>;
  states?: Readonly<
    Record<
      string,
      {
        state: string;
        last_updated?: string;
        attributes?: { unit_of_measurement?: string; state_class?: string; friendly_name?: string };
      }
    >
  >;
  user?: { id?: string; is_admin: boolean };
  themes?: { darkMode: boolean };
  locale?: {
    number_format: string;
    time_format?: "12" | "24" | "language" | "system";
    date_format?: "language" | "system" | "DMY" | "MDY" | "YMD";
  };
  connection?: {
    connected: boolean;
    addEventListener(event: "ready" | "disconnected", listener: () => void): void;
    removeEventListener(event: "ready" | "disconnected", listener: () => void): void;
    subscribeMessage<T>(
      callback: (event: T) => void,
      message: { type: string; [key: string]: unknown },
      options: { resubscribe: boolean },
    ): Promise<() => Promise<void>>;
  };
  callApi?<T>(method: "GET" | "DELETE", path: string): Promise<T>;
  callWS<T>(message: { type: string; [key: string]: unknown }): Promise<T>;
  loadBackendTranslation?(
    category: "exceptions",
    integrations: string[],
  ): Promise<(key: string, values?: Record<string, string>) => string | undefined>;
}

type BreweryRequest = {
  [Command in keyof Commands]: { type: Command } & Commands[Command]["request"];
}[keyof Commands];

export function callBreweryWS<Request extends BreweryRequest>(
  hass: HomeAssistant,
  message: Request &
    Record<Exclude<keyof Request, keyof Extract<BreweryRequest, { type: Request["type"] }>>, never>,
): Promise<Commands[Request["type"]]["result"]> {
  return hass.callWS(message);
}

export function wsErrorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export async function breweryWsError(hass: HomeAssistant | undefined, error: unknown) {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    "translation_domain" in error &&
    error.translation_domain === "brewery" &&
    "translation_key" in error &&
    error.translation_key === error.code
  ) {
    const placeholders =
      "translation_placeholders" in error &&
      error.translation_placeholders &&
      typeof error.translation_placeholders === "object"
        ? Object.fromEntries(
            Object.entries(error.translation_placeholders).filter(
              ([, value]) => typeof value === "string",
            ),
          )
        : undefined;
    const path: string | undefined =
      placeholders && Object.hasOwn(placeholders, "path") ? placeholders.path : undefined;
    const fieldMessageKey: string | undefined =
      error.code === "invalid_brew_input" && typeof placeholders?.field_message_key === "string"
        ? placeholders.field_message_key
        : undefined;
    if (path !== undefined && fieldMessageKey) return { path, fieldMessageKey };
    try {
      const localize = await hass?.loadBackendTranslation?.("exceptions", ["brewery"]);
      const message = localize?.(
        `component.brewery.exceptions.${error.translation_key}.message`,
        placeholders,
      );
      if (message) return { message, path };
    } catch (translationError) {
      console.warn("Could not load Brewery exception translations", translationError);
    }
    if (path !== undefined) return { path };
  }
  console.warn("Brewery WebSocket request failed", error);
  return {};
}
