import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateModels, readSchemas } from "./types.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "brewery-mapper-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function writeSchema(name: string, schema: object) {
  writeFileSync(join(directory, name), JSON.stringify(schema));
}

function generate(definitions: object) {
  return generateModels(
    JSON.stringify({ $defs: definitions }),
    join(directory, "models.jsonschema"),
    readSchemas([directory]),
  );
}

describe("schema references", () => {
  it("uses nested base IDs and resolves transitive dependencies through local aliases", async () => {
    writeSchema("recipe.json", {
      $id: "https://schemas.example/recipe.json",
      $defs: { nested: { $id: "nested/entry.json", $ref: "unit.json" } },
      $ref: "nested/entry.json",
    });
    writeSchema("unit.json", {
      $id: "https://schemas.example/nested/unit.json",
      $ref: "../quantity.json#/$defs/volume",
    });
    writeSchema("quantity.json", {
      $id: "https://schemas.example/quantity.json",
      $defs: { volume: { const: "litre" } },
    });
    const output = await generate({
      Relative: { $ref: "recipe.json" },
      Absolute: { $ref: "https://schemas.example/recipe.json" },
    });
    expect(output).toContain('"litre"');
    const relative = output.match(/^Relative: (\w+)$/m)?.[1];
    expect(relative).toBeDefined();
    expect(output).toMatch(new RegExp(`^Absolute: ${relative}$`, "m"));
  });

  it("changes the watch identity when a dependent file changes", () => {
    writeSchema("recipe.json", { $ref: "quantity.json" });
    writeSchema("quantity.json", { type: "number" });
    const before = readSchemas([directory]);
    writeSchema("quantity.json", { type: "string" });
    const after = readSchemas([directory]);
    expect(after.watchedFiles).toContain(join(directory, "quantity.json"));
    expect(after.configIdentity).not.toBe(before.configIdentity);
  });

  it.each([
    { $ref: "https://schemas.example/not-installed.json" },
    { if: { $ref: "missing.json" } },
    { $ref: "#/$defs/missing" },
  ])("diagnoses missing references even inside validation-only constructs", async (broken) => {
    writeSchema("broken.json", broken);
    await expect(generate({ Broken: { $ref: "broken.json" } })).rejects.toThrow(
      /Unresolved schema reference .* from .*broken.json/,
    );
  });
});

describe("schema projection", () => {
  it("preserves required discriminators and branch-required inherited properties", async () => {
    const output = await generate({
      Entry: {
        type: "object",
        properties: { metric: { enum: ["volume", "density"] }, reading: { type: "number" } },
        required: ["metric"],
        oneOf: [
          { properties: { metric: { const: "volume" } }, required: ["reading"] },
          { properties: { metric: { const: "density" } } },
        ],
      },
    });
    expect(output).toMatch(/metric: "volume"\s+reading: number/);
    expect(output).toContain('metric: "density"');
  });

  it("projects a closed dictionary using the inherited value schema", async () => {
    const output = await generate({
      Messages: {
        $ref: "#/$defs/Map",
        required: ["title", "subtitle"],
        maxProperties: 2,
      },
      Map: { type: "object", additionalProperties: { type: "string" } },
    });
    expect(output).toMatch(/title: string\s+subtitle: string/);
  });

  it("requires all declared fields when a closed object has the same minimum size", async () => {
    const output = await generate({
      Messages: {
        type: "object",
        properties: { first: { type: "string" }, second: { type: "string" } },
        minProperties: 2,
        additionalProperties: false,
      },
    });
    expect(output).toMatch(/first: string\s+second: string/);
  });

  it("keeps a scalar compatible with a sibling validation-only constraint", async () => {
    const output = await generate({
      Amount: {
        $ref: "#/$defs/Quantity",
        properties: { value: { minimum: 0 } },
      },
      Quantity: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
    });
    expect(output).toContain("value: number");
    expect(output).toContain("value?: unknown");
  });
});

it("keeps the public export independent from a schema title", async () => {
  writeSchema("recipe.json", {
    title: "Recipe",
    type: "object",
    properties: { name: { type: "string" } },
  });
  const output = await generate({ Recipe: { $ref: "recipe.json" } });
  expect(output.match(/export (?:type|interface) Recipe\b/g)).toEqual(["export type Recipe"]);
});

it("keeps a referenced unit literal and its sibling restriction", async () => {
  const output = await generate({
    Measured: {
      $ref: "#/$defs/Quantity",
      properties: { unit: { const: "ml" } },
    },
    Quantity: {
      type: "object",
      properties: { unit: { enum: ["ml", "l"] } },
      required: ["unit"],
    },
  });
  expect(output).toContain('unit?: "ml"');
  expect(output).toContain('unit: ("ml" | "l")');
});

it("reports collisions between top-level IDs and nested resources", () => {
  const id = "https://schemas.example/duplicate.json";
  writeSchema("first.json", { $id: id, type: "number" });
  writeSchema("second.json", { $defs: { nested: { $id: id, type: "string" } } });
  expect(() => readSchemas([directory])).toThrow(
    /Duplicate schema URI https:\/\/schemas.example\/duplicate\.json: .*first\.json and .*second\.json\/\$defs\/nested/,
  );
});

it("reports collisions between a file alias and a schema ID", () => {
  writeSchema("first.json", { type: "number" });
  writeSchema("second.json", { $id: "first.json", type: "string" });
  expect(() => readSchemas([directory])).toThrow(
    /Duplicate schema URI file:.*first\.json.*second\.json/,
  );
});

it("exports multiple selected contracts from a definition-only schema", async () => {
  writeSchema("websocket.json", {
    $defs: { RecipeResult: { type: "string" }, BatchResult: { type: "number" } },
  });
  const output = await generate({
    RecipeResult: { $ref: "websocket.json#/$defs/RecipeResult" },
    BatchResult: { $ref: "websocket.json#/$defs/BatchResult" },
  });
  expect(output).toContain('export type RecipeResult = Models["RecipeResult"]');
  expect(output).toContain('export type BatchResult = Models["BatchResult"]');
});
