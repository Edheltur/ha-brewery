import type { Commands } from "./models.jsonschema";

export interface HomeAssistant {
  language: string;
  config?: { time_zone: string };
  states?: Readonly<Record<string, { state: string }>>;
  user?: { is_admin: boolean };
  locale?: { number_format: string; time_format?: "12" | "24" | "language" | "system" };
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
    const path =
      "translation_placeholders" in error &&
      error.translation_placeholders &&
      typeof error.translation_placeholders === "object" &&
      "path" in error.translation_placeholders &&
      typeof error.translation_placeholders.path === "string"
        ? error.translation_placeholders.path
        : undefined;
    try {
      const localize = await hass?.loadBackendTranslation?.("exceptions", ["brewery"]);
      const message = localize?.(
        `component.brewery.exceptions.${error.translation_key}.message`,
        path === undefined ? undefined : { path },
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
