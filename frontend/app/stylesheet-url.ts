export function stylesheetUrl(entry: string): URL {
  const entryUrl = new URL(entry);
  const stylesheet = new URL("brewery-card.css", entryUrl);
  const version = entryUrl.searchParams.get("v");
  if (version !== null) stylesheet.searchParams.set("v", version);
  return stylesheet;
}
