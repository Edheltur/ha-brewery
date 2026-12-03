import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateDocuments, readSchemas } from "../scripts/document-mapper/types.mjs";

const entry = fileURLToPath(new URL("./documents.jsonschema", import.meta.url));

describe("document content mapper", () => {
  it.each([
    "../custom_components/brewery/schemas/recipe.json#/$defs/missing",
    "https://raw.githubusercontent.com/beerjson/beerjson/main/json/not-installed.json",
  ])("diagnoses unresolved references to %s", async (reference) => {
    const source = JSON.stringify({ $defs: { Broken: { $ref: reference } } });
    await expect(generateDocuments(source, entry, readSchemas())).rejects.toThrow(
      `Unresolved schema reference ${reference}`,
    );
  });
});
