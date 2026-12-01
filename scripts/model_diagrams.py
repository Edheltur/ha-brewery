"""Generate the Markdown class diagrams from the integration's JSON Schemas."""

import json
from pathlib import Path
from urllib.parse import urldefrag

ROOT = Path(__file__).resolve().parents[1]
SCHEMAS = ROOT / "custom_components/brewery/schemas"


def class_name(name):
    """Convert a schema identifier to a diagram class name."""
    return "".join(part.capitalize() for part in name.split("_"))


class Diagram:
    """Build a Mermaid class diagram for a schema."""

    def __init__(self, path, schemas):
        self.path = path
        self.schemas = schemas
        self.classes = {}
        self.edges = []

    def reference(self, ref):
        """Resolve a reference to a diagram class name."""
        filename, fragment = urldefrag(ref)
        if filename.startswith("https://"):
            return fragment.split("/")[-1]
        schema = self.schemas[filename or self.path]
        for part in fragment.split("/")[1:]:
            schema = schema[part.replace("~1", "/").replace("~0", "~")]
        name = class_name(fragment.split("/")[-1] if fragment else Path(filename).stem)
        if schema.get("type") == "object" and filename in ("", self.path):
            self.object(name, schema)
        return name

    def value(self, schema, owner, field, suffix=""):
        """Describe a field type and expand inline object types."""
        if "$ref" in schema:
            return self.reference(schema["$ref"])
        if schema.get("type") == "array":
            return self.value(schema["items"], owner, field, suffix) + "[]"
        if schema.get("type") == "object":
            extra = schema.get("additionalProperties")
            if isinstance(extra, dict) and not schema.get("properties"):
                return "map of " + self.value(extra, owner, field, suffix + "Value")
            name = owner + class_name(field) + suffix
            self.object(name, schema)
            return name
        for keyword in ("oneOf", "anyOf"):
            if keyword in schema:
                return " or ".join(
                    self.value(option, owner, field, suffix + str(index))
                    for index, option in enumerate(schema[keyword], 1)
                )
        if "const" in schema:
            return str(schema["const"])
        if "enum" in schema:
            return " or ".join(map(str, schema["enum"]))
        kind = schema.get("type", "variant")
        return schema.get("format") or (
            " or ".join(kind) if isinstance(kind, list) else kind
        )

    def object(self, name, schema):
        """Expand a schema object into class members and relationships."""
        if name in self.classes:
            return
        members = self.classes[name] = []
        for base in schema.get("allOf", []):
            if "$ref" in base:
                self.edges.append(f"{self.reference(base['$ref'])} <|-- {name}")
        for field, prop in schema.get("properties", {}).items():
            required = field in schema.get("required", [])
            value = self.value(prop, name, field)
            items = prop.get("items", {})
            variants = items.get("oneOf", [])
            if variants and all(
                "$ref" in v and v["$ref"].startswith("#/$defs/") for v in variants
            ):
                definitions = self.schemas[self.path]["$defs"]
                bases = [
                    {
                        base["$ref"]
                        for base in definitions[v["$ref"].split("/")[-1]].get(
                            "allOf", []
                        )
                        if "$ref" in base
                    }
                    for v in variants
                ]
                shared = set.intersection(*bases)
                if len(shared) == 1:
                    value = self.reference(shared.pop()) + "[]"
            element = value.removesuffix("[]").removeprefix("map of ")
            if element in self.classes or (
                "$ref" in prop
                and prop["$ref"].endswith(".json")
                and self.schemas[prop["$ref"]].get("type") == "object"
            ):
                count = (
                    "0..*"
                    if value.endswith("[]") or value.startswith("map of ")
                    else ("1" if required else "0..1")
                )
                if value.endswith("[]") and required and prop.get("minItems"):
                    count = f"{prop['minItems']}..*"
                label = f"{field} by key" if value.startswith("map of ") else field
                self.edges.append(f'{name} *-- "{count}" {element} : {label}')
            else:
                members.append(f"{field}{'' if required else '?'} : {value}")
        # Discriminator branches add fields or narrow the types of existing fields.
        for index, option in enumerate(schema.get("oneOf", []), 1):
            if option.get("properties"):
                variant = f"{name}Variant{index}"
                self.object(
                    variant,
                    {
                        **option,
                        "required": schema.get("required", [])
                        + option.get("required", []),
                    },
                )
                self.edges.append(f"{name} <|-- {variant}")

    def render(self):
        """Render the accumulated class diagram."""
        schema = self.schemas[self.path]
        root = class_name(Path(self.path).stem)
        self.object(root, schema)
        if schema.get("type") != "object":
            self.classes[root].append(f"value : {self.value(schema, root, 'value')}")
        for key, definition in schema.get("$defs", {}).items():
            label = class_name(key)
            if label not in self.classes and definition.get("type") != "object":
                self.classes[label] = [f"value : {self.value(definition, root, key)}"]
        lines = []
        for label, members in self.classes.items():
            if members:
                lines.append(f"    class {label} {{")
                lines.extend(f"        {member}" for member in members)
                lines.append("    }")
            else:
                lines.append(f"    class {label}")
        lines.extend(f"    {edge}" for edge in self.edges)
        return lines


def process_diagram(process):
    """Render the process stages, actions and transitions from the bundled config."""
    stages = process["stages"]
    lines = ["flowchart TD"]
    local_targets = {process["initial_stage"]} | {
        command["to"]
        for stage in stages
        for command in stage.get("commands", [])
        if "to" in command
    }
    for stage in stages:
        if stage["name"] not in local_targets and not stage.get("commands"):
            continue
        lines.append(f'    s_{stage["name"]}["{stage["title"]}"]')
    for stage in stages:
        local = stage.get("commands", [])
        titles = [
            action["title"]
            for action in local
            if action.get("type") not in (None, "note")
        ]
        if titles:
            name = stage["name"]
            lines.append(f'    a_{name}["{"<br/>".join(titles)}"]')
            lines.append(f"    s_{name} -.- a_{name}")
    lines.append("    planned([Запланирована])")
    lines.append(f"    planned -->|Начать варку| s_{process['initial_stage']}")
    for stage in stages:
        local = [c for c in stage.get("commands", []) if "to" in c]
        for transition in local:
            lines.append(
                f"    s_{stage['name']} -->|{transition['title']}| s_{transition['to']}"
            )
    common = process.get("common_commands", [])
    if common:
        titles = ["На любом рабочем этапе"] + [
            c["title"] for c in common if "type" in c
        ]
        lines.append(f'    common["{"<br/>".join(titles)}"]')
    for command in common:
        if "to" in command:
            end = f"common_end_{command['name']}"
            lines.append(f'    common -->|{command["title"]}| {end}[" "]')
            lines.append(f"    style {end} fill:none,stroke:none")
    return "\n".join(lines)


def main() -> None:
    """Generate and print the Markdown diagrams."""
    schemas = {
        p.name: json.loads(p.read_text()) for p in sorted(SCHEMAS.glob("*.json"))
    }
    sections = [
        "# Модели ha-brewery",
        "Каждая схема показана отдельно. Ромб обозначает вложенное значение, "
        "треугольник — общий тип или вариант. У поля со знаком ? значение можно опустить. "
        "Для вариантов обязательность полей читается вместе с общим типом. "
        "Например, Note требует text. "
        "Массивы обозначены [], словари — map of. Типы BeerJSON показаны по имени. "
        "Ограничения значений и междокументные ссылки по ID описаны в исходных контрактах.",
    ]
    # Instance references are domain rules. JSON Schema describes these as scalar fields.
    overview = ["classDiagram", "    direction TB"]
    for owner, field, target, relation in [
        ("batch", "brew", "brew", '*-- "1"'),
        ("brew", "recipe_id", "recipe", '--> "0..1"'),
        ("brew", "recipe", "recipe", '*-- "0..1"'),
        ("brew", "process", "process", '*-- "0..1"'),
    ]:
        if field in schemas[f"{owner}.json"]["properties"]:
            overview.append(
                f"    {class_name(owner)} {relation} {class_name(target)} : {field}"
            )
    sections.extend(
        [
            "## Связи основных документов",
            "Стрелки обозначают предметные ссылки по ID. "
            "Ссылка на рецепт используется только до старта; после старта варка содержит снимки рецепта и процесса.",
            "```mermaid\n" + "\n".join(overview) + "\n```",
        ]
    )
    combined = ["classDiagram", "    direction TB"]
    # Composition is already generated from the owning schema.
    combined.extend(line for line in overview[2:] if " --> " in line)
    for path in schemas:
        body = Diagram(path, schemas).render()
        combined.extend(body)
        diagram = "\n".join(["classDiagram", "    direction TB", *body])
        sections.append(f"## {path}\n\n```mermaid\n{diagram}\n```")
    sections.append(
        "## Все схемы на одной диаграмме\n\n"
        + "```mermaid\n"
        + "\n".join(combined)
        + "\n```"
    )
    process = json.loads((SCHEMAS.parent / "data" / "process.json").read_text())
    sections.append(
        "## Процесс варки\n\n```mermaid\n" + process_diagram(process) + "\n```"
    )
    print("\n\n".join(sections))


if __name__ == "__main__":
    main()
