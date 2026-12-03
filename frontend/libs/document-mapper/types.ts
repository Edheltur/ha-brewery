import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compile, type JSONSchema } from "json-schema-to-typescript";

const schemaMaps = ["$defs", "properties", "patternProperties", "dependentSchemas"] as const;
const schemaArrays = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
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
] as const;

type Schema = boolean | SchemaObject;
interface SchemaObject {
  $defs?: Record<string, Schema>;
  properties?: Record<string, Schema>;
  patternProperties?: Record<string, Schema>;
  dependentSchemas?: Record<string, Schema>;
  allOf?: Schema[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  prefixItems?: Schema[];
  items?: Schema;
  additionalProperties?: Schema;
  unevaluatedProperties?: Schema;
  unevaluatedItems?: Schema;
  propertyNames?: Schema;
  contains?: Schema;
  not?: Schema;
  if?: Schema;
  then?: Schema;
  else?: Schema;
  contentSchema?: Schema;
  $id?: string;
  $ref?: string;
  title?: string;
  required?: string[];
  minProperties?: number;
  maxProperties?: number;
  [annotation: string]: unknown;
}

function children(schema: SchemaObject): [string, Schema][] {
  return [
    ...schemaMaps.flatMap((keyword) =>
      Object.entries(schema[keyword] ?? {}).map(([name, child]): [string, Schema] => [
        `/${keyword}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        child,
      ]),
    ),
    ...schemaArrays.flatMap((keyword) =>
      (schema[keyword] ?? []).map((child, index): [string, Schema] => [
        `/${keyword}/${index}`,
        child,
      ]),
    ),
    ...schemaValues.flatMap((keyword): [string, Schema][] => {
      const child = schema[keyword];
      return child === undefined ? [] : [[`/${keyword}`, child]];
    }),
  ];
}

export function readSchemas(directories: readonly string[]) {
  const sources = new Map<string, Schema>();
  const scopes = new WeakMap<SchemaObject, URL>();
  const watchedFiles: string[] = [];

  const locations = new Map<string, string>();
  function register(uri: string, schema: Schema, location: string) {
    const previous = locations.get(uri);
    if (previous !== undefined && sources.get(uri) !== schema) {
      throw new Error(`Duplicate schema URI ${uri}: ${previous} and ${location}`);
    }
    sources.set(uri, schema);
    locations.set(uri, location);
  }

  function index(schema: Schema, base: URL, location: string) {
    if (typeof schema === "boolean") return;
    if (schema.$id !== undefined) {
      base = new URL(schema.$id, base);
      register(base.href, schema, location);
    }
    scopes.set(schema, base);
    for (const [pointer, child] of children(schema)) index(child, base, location + pointer);
  }
  const hash = createHash("sha256");
  for (const directory of directories) {
    for (const name of readdirSync(directory).sort()) {
      if (!name.endsWith(".json")) continue;
      const path = resolve(directory, name);
      const text = readFileSync(path, "utf8");
      const schema = JSON.parse(text) as Schema;
      const url = pathToFileURL(path);
      register(url.href, schema, path);
      index(schema, url, path);
      watchedFiles.push(path);
      hash.update(path).update("\0").update(text).update("\0");
    }
  }
  return { sources, scopes, watchedFiles, configIdentity: hash.digest("hex") };
}

function resolveReference(ref: string, base: URL, sources: ReadonlyMap<string, Schema>) {
  const target = new URL(ref, base);
  const pointer = decodeURIComponent(target.hash.slice(1));
  target.hash = "";
  const resource = sources.get(target.href);
  let value: unknown = resource;
  for (const token of pointer ? pointer.slice(1).split("/") : []) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    value =
      value && typeof value === "object" && Object.hasOwn(value, key)
        ? (value as Record<string, unknown>)[key]
        : undefined;
  }
  if (
    (typeof value !== "boolean" && (typeof value !== "object" || !value || Array.isArray(value))) ||
    (pointer && !pointer.startsWith("/"))
  ) {
    throw new Error(`Unresolved schema reference ${ref} from ${base.href}`);
  }
  return { target, pointer, resource, schema: value as Schema };
}

export async function generateModels(
  content: string,
  fileName: string,
  { sources: catalog, scopes }: ReturnType<typeof readSchemas>,
) {
  const entry = JSON.parse(content) as SchemaObject;
  const exports = entry.$defs ?? {};
  const definitions = new Map<string, Schema>();
  const references = new Map<string, string>();
  const entryUrl = pathToFileURL(fileName);
  const sources = new Map(catalog).set(entryUrl.href, entry);

  // Validate the reachable graph before projecting away validation-only keywords.
  const visited = new WeakSet<SchemaObject>();
  function checkReferences(schema: Schema, base: URL) {
    if (typeof schema === "boolean" || visited.has(schema)) return;
    visited.add(schema);
    base = scopes.get(schema) ?? new URL(schema.$id ?? "", base);
    if (schema.$ref !== undefined) {
      const ref = resolveReference(schema.$ref, base, sources);
      checkReferences(ref.schema, ref.target);
    }
    for (const [, child] of children(schema)) checkReferences(child, base);
  }
  checkReferences(entry, entryUrl);

  function bundle(schema: Schema, base: URL): Schema {
    if (typeof schema === "boolean") return schema;
    // Generator titles can collide with public names declared by the entry point.
    const { $id, $ref, $defs: _definitions, title: _title, ...rest } = schema;
    base = scopes.get(schema) ?? new URL($id ?? "", base);
    // The generator does not infer required names from the size of a closed object.
    if (
      rest.additionalProperties === false &&
      rest.minProperties === Object.keys(rest.properties ?? {}).length
    ) {
      rest.required = Object.keys(rest.properties ?? {});
    }
    // The generator emits branches independently and misses inherited required fields.
    const parentRequired = rest.required;
    if (rest.oneOf && parentRequired) {
      rest.oneOf = rest.oneOf.map((branch) => {
        if (typeof branch === "boolean") return branch;
        const properties = { ...branch.properties };
        for (const key of branch.required ?? []) {
          if (!Object.hasOwn(properties, key) && Object.hasOwn(rest.properties ?? {}, key)) {
            const inherited = rest.properties?.[key];
            if (inherited !== undefined) properties[key] = inherited;
          }
        }
        const required = new Set([
          ...(branch.required ?? []),
          ...parentRequired.filter((key) => Object.hasOwn(properties, key)),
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
      const child = rest[keyword];
      if (child !== undefined) rest[keyword] = bundle(child, base);
    }
    if ($ref !== undefined) {
      const { target, pointer, resource, schema: value } = resolveReference($ref, base, sources);
      const resourceBase =
        (resource && typeof resource === "object" ? scopes.get(resource) : undefined) ?? target;
      const identity = resourceBase.href + "#" + pointer;
      let name = references.get(identity);
      if (name === undefined) {
        name = `Schema${references.size}`;
        references.set(identity, name);
        definitions.set(name, bundle(value, resourceBase));
      }
      const reference = { $ref: `#/$defs/${name}` };
      const siblings = Object.keys(rest).filter((key) => key !== "description");
      if (!siblings.length) return reference;
      // Preserve Draft 2020-12 siblings that the generator would lose on dereferencing.
      rest.allOf = [...(rest.allOf ?? []), reference];
    }
    // Closed homogeneous maps declare keys via required and maxProperties.
    const required = rest.required;
    const bundledTarget = (part: Schema) =>
      typeof part === "object" && part.$ref
        ? definitions.get(part.$ref.slice("#/$defs/".length))
        : undefined;
    if (required && required.length === rest.maxProperties) {
      const inheritedMap = rest.allOf
        ?.map(bundledTarget)
        .find(
          (part): part is SchemaObject =>
            typeof part === "object" && typeof part.additionalProperties === "object",
        );
      const values = rest.additionalProperties || inheritedMap?.additionalProperties;
      if (values) {
        rest.properties = Object.fromEntries(
          required.map((key) => [key, rest.properties?.[key] ?? values]),
        );
        rest.additionalProperties = false;
        if (inheritedMap) {
          rest.allOf = rest.allOf?.filter((part) => bundledTarget(part) !== inheritedMap);
          if (!rest.allOf?.length) delete rest.allOf;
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
      $defs: Object.fromEntries(definitions),
      // The generator supports boolean subschemas, but its public type describes Draft 4.
    } as JSONSchema,
    "Models",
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
    names.map((name) => `export type ${name} = Models[${JSON.stringify(name)}];`).join("\n")
  );
}
