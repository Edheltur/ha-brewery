import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile } from "json-schema-to-typescript";

const schemaMaps = ["$defs", "properties", "patternProperties", "dependentSchemas"];
const schemaArrays = ["allOf", "anyOf", "oneOf", "prefixItems"];
const schemaValues = [
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
];

const schemas = fileURLToPath(new URL("../../custom_components/brewery/schemas/", import.meta.url));
const beerjson = fileURLToPath(
  new URL("../../node_modules/@beerjson/beerjson/json/", import.meta.url),
);

export function readSchemas() {
  const sources = new Map();
  const scopes = new WeakMap();
  const watchedFiles = [];

  function index(schema, base) {
    if (typeof schema === "boolean") return;
    if (schema.$id !== undefined) {
      base = new URL(schema.$id, base);
      sources.set(base.href, schema);
    }
    scopes.set(schema, base);
    for (const keyword of schemaMaps) {
      for (const child of Object.values(schema[keyword] ?? {})) index(child, base);
    }
    for (const keyword of schemaArrays) {
      for (const child of schema[keyword] ?? []) index(child, base);
    }
    for (const keyword of schemaValues) {
      if (keyword in schema) index(schema[keyword], base);
    }
  }
  const hash = createHash("sha256");
  for (const directory of [schemas, beerjson]) {
    for (const name of readdirSync(directory).sort()) {
      if (!name.endsWith(".json")) continue;
      const path = resolve(directory, name);
      const text = readFileSync(path, "utf8");
      const schema = JSON.parse(text);
      const url = pathToFileURL(path);
      sources.set(url.href, schema);
      index(schema, url);
      watchedFiles.push(path);
      hash.update(path).update("\0").update(text).update("\0");
    }
  }
  return { sources, scopes, watchedFiles, configIdentity: hash.digest("hex") };
}

export async function generateDocuments(content, fileName, { sources, scopes }) {
  const { $defs: exports } = JSON.parse(content);
  const definitions = {};
  const references = new Map();
  const entryUrl = pathToFileURL(fileName);
  sources = new Map(sources).set(entryUrl.href, { $defs: exports });

  function bundle(schema, base) {
    if (typeof schema === "boolean") return schema;
    const { $id, $ref, $defs, title, ...rest } = schema;
    base = scopes.get(schema) ?? new URL($id ?? "", base);
    if (
      rest.additionalProperties === false &&
      rest.minProperties === Object.keys(rest.properties ?? {}).length
    ) {
      rest.required = Object.keys(rest.properties ?? {});
    }
    // A field required by the enclosing object stays required in each typed branch.
    if (rest.oneOf && rest.required) {
      rest.oneOf = rest.oneOf.map((branch) => {
        if (typeof branch === "boolean") return branch;
        const properties = { ...branch.properties };
        for (const key of branch.required ?? []) {
          if (!Object.hasOwn(properties, key) && Object.hasOwn(rest.properties ?? {}, key)) {
            properties[key] = rest.properties[key];
          }
        }
        const required = new Set([
          ...(branch.required ?? []),
          ...rest.required.filter((key) => Object.hasOwn(properties, key)),
        ]);
        return { ...branch, properties, required: [...required] };
      });
    }
    // A validation-only property constraint contributes no TypeScript shape.
    if (
      $ref === undefined &&
      ![
        "type",
        "properties",
        "additionalProperties",
        "patternProperties",
        "const",
        "enum",
        "allOf",
        "anyOf",
        "oneOf",
        "items",
      ].some((key) => key in rest)
    ) {
      return true;
    }
    for (const keyword of schemaMaps.slice(1)) {
      if (rest[keyword]) {
        rest[keyword] = Object.fromEntries(
          Object.entries(rest[keyword]).map(([key, value]) => [key, bundle(value, base)]),
        );
      }
    }
    for (const keyword of schemaArrays) {
      if (rest[keyword]) rest[keyword] = rest[keyword].map((value) => bundle(value, base));
    }
    for (const keyword of schemaValues) {
      if (keyword in rest) rest[keyword] = bundle(rest[keyword], base);
    }
    if ($ref !== undefined) {
      const target = new URL($ref, base);
      const pointer = decodeURIComponent(target.hash.slice(1));
      target.hash = "";
      const resource = sources.get(target.href);
      let value = resource;
      for (const token of pointer ? pointer.slice(1).split("/") : []) {
        const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
        value = value && Object.hasOwn(value, key) ? value[key] : undefined;
      }
      if (value === undefined || (pointer && !pointer.startsWith("/"))) {
        throw new Error(`Unresolved schema reference ${$ref} from ${base.href}`);
      }
      const resourceBase = scopes.get(resource) ?? target;
      const identity = resourceBase.href + "#" + pointer;
      if (!references.has(identity)) {
        const name = `Schema${references.size}`;
        references.set(identity, name);
        const definition = bundle(value, resourceBase);
        definitions[name] = definition;
      }
      const reference = { $ref: `#/$defs/${references.get(identity)}` };
      const siblings = Object.keys(rest).filter((key) => key !== "description");
      if (!siblings.length) return reference;
      rest.allOf = [...(rest.allOf ?? []), reference];
    }
    // Closed homogeneous maps declare keys via required and maxProperties.
    if (rest.required && rest.required.length === rest.maxProperties) {
      const inheritedMap = rest.allOf
        ?.map((part) => definitions[part.$ref?.split("/").at(-1)])
        .find((part) => part?.additionalProperties && part.additionalProperties !== true);
      const values = rest.additionalProperties || inheritedMap?.additionalProperties;
      if (values) {
        rest.properties = Object.fromEntries(
          rest.required.map((key) => [key, rest.properties?.[key] ?? values]),
        );
        rest.additionalProperties = false;
        if (inheritedMap) {
          rest.allOf = rest.allOf.filter(
            (part) => definitions[part.$ref?.split("/").at(-1)] !== inheritedMap,
          );
          if (!rest.allOf.length) delete rest.allOf;
        }
      }
    }
    return rest;
  }

  const names = Object.keys(exports);
  const properties = Object.fromEntries(
    Object.entries(exports).map(([name, schema]) => [name, bundle(schema, entryUrl)]),
  );
  const types = await compile(
    {
      type: "object",
      properties,
      required: names,
      additionalProperties: false,
      $defs: definitions,
    },
    "Documents",
    {
      bannerComment: "",
      format: false,
      additionalProperties: false,
      $refOptions: { resolve: { file: false, http: false } },
    },
  );
  return (
    types +
    "\n" +
    names.map((name) => `export type ${name} = Documents[${JSON.stringify(name)}];`).join("\n")
  );
}
