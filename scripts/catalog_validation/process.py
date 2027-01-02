"""Validate process transitions, commands and context bindings."""

from custom_components.brewery.documents.carbonation_process import (
    PRIMING_HANDLERS,
    SPUNDING_HANDLERS,
    TRANSITION_HANDLERS,
    Context,
)


def reachable(initial, edges):
    """Return all nodes reachable from the initial node."""
    visited = set()
    pending = [initial]
    while pending:
        node = pending.pop()
        if node not in visited:
            visited.add(node)
            pending.extend(edges.get(node, ()))
    return visited


def stage_commands(process, stage):
    """Include process-wide commands on stages with a local transition."""
    local = stage.get("commands", [])
    if any("to" in command for command in local):
        return local + process.get("common_commands", [])
    return local


def check_stage_commands(stage, names, commands):
    """Check command references and prerequisite cycles within one stage."""
    location = f"process.json: {stage['name']}"
    actions = [command for command in commands if "type" in command]
    transitions = [command for command in commands if "to" in command]
    action_names = {action["name"]: action for action in actions}
    command_names = [command["name"] for command in commands]
    if len(set(command_names)) != len(command_names):
        yield f"{location}: duplicate command name"
    if sum(action["type"] == "hop_refinement" for action in actions) > 1:
        yield f"{location}: duplicate hop refinement"
    if actions and not transitions:
        yield f"{location}: terminal stage has actions"
    dependencies = {}
    for action in actions:
        name = action["name"]
        required = action.get("prerequisites", [])
        dependencies[name] = required
        for dependency in required:
            target = action_names.get(dependency)
            if target is None or target["type"] != "confirm_operation":
                yield f"{location}.{name}: invalid prerequisite {dependency!r}"
        timing = action.get("timing")
        if (
            timing
            and timing["relative_to"] == "stage_end"
            and "planned_duration" not in stage
        ):
            yield f"{location}.{name}: stage_end timing requires planned_duration"
    for name, required in dependencies.items():
        if any(name in reachable(dependency, dependencies) for dependency in required):
            yield f"{location}.{name}: cyclic prerequisites"
    for transition in transitions:
        if transition["to"] not in names:
            yield f"{location}: unknown target {transition['to']!r}"


def check_process_links(process):
    """Check names, references, reachability and terminal paths."""
    if any(
        c.get("type") == "hop_refinement" for c in process.get("common_commands", [])
    ):
        yield "process.json: hop refinement must be declared in a stage"
    stages = process["stages"]
    names = {stage["name"] for stage in stages}
    if len(names) != len(stages):
        yield "process.json: duplicate stage name"
        return
    initial = process["initial_stage"]
    if initial not in names:
        yield f"process.json: unknown initial stage {initial!r}"
        return
    edges = {
        stage["name"]: [c["to"] for c in stage_commands(process, stage) if "to" in c]
        for stage in stages
    }
    terminals = {name for name, targets in edges.items() if not targets}
    if initial in terminals:
        yield "process.json: initial stage is terminal"
    for stage in stages:
        yield from check_stage_commands(stage, names, stage_commands(process, stage))
    for name in sorted(names - reachable(initial, edges)):
        yield f"process.json: unreachable stage {name!r}"
    if "completed" not in terminals:
        yield "process.json: completed must be a terminal stage"
    for name in sorted(names - terminals):
        if "completed" not in reachable(name, edges):
            yield f"process.json: no path to completed from {name!r}"


def context_field(schema, pointer):
    """Resolve a field pointer against the context contract, not sample data."""
    if not pointer.startswith("/"):
        return None
    for part in pointer[1:].split("/"):
        name = part.replace("~1", "/").replace("~0", "~")
        schema = schema.get("properties", {}).get(name)
        if schema is None:
            return None
        # Quantities and other referenced values are atomic for hint binding.
        if "$ref" in schema:
            schema = {
                key: value for key, value in schema.items() if key != "properties"
            }
    return schema


def check_hint(hint, context, location):
    """Check list sources and scalar or quantity arguments."""
    root = context
    if hint["type"] == "list":
        source = hint["source"]
        field = context_field(context, source) or {}
        if field.get("type") != "array" or field["items"].get("type") != "object":
            yield f"{location}: list source {source!r} is not an array of objects"
            return
        root = field["items"]
    for argument, pointer in hint["args"].items():
        field = context_field(root, pointer)
        if field is None or field.get("type") in ("array", "object"):
            yield f"{location}.args.{argument}: invalid value reference {pointer!r}"


def check_process_bindings(process, context, *, carbonation=None):
    """Check boolean bindings and executable handlers for this process family."""
    handlers = {
        "forced": TRANSITION_HANDLERS,
        "spunding": SPUNDING_HANDLERS,
        "priming": PRIMING_HANDLERS,
    }.get(carbonation, {})
    if carbonation:
        context = {
            "properties": {
                key: {"type": "boolean"}
                for key in Context(
                    "continuous" if carbonation == "forced" else None
                ).guards()
            }
        }
    for stage in process["stages"]:
        for action in stage_commands(process, stage):
            location = f"process.json: {stage['name']}.{action['name']}"
            for binding in ("applicable_when", "guard"):
                if binding in action:
                    pointer = action[binding]
                    field = context_field(context, pointer) or {}
                    if field.get("type") != "boolean":
                        yield f"{location}.{binding}: reference {pointer!r} is not boolean"
            if "handler" in action and action["handler"] not in handlers:
                yield f"{location}.handler: unregistered transition handler {action['handler']!r}"
            if (
                carbonation
                and "type" in action
                and action["type"] != "confirm_operation"
            ):
                yield f"{location}: unsupported carbonation action {action['type']!r}"
            for index, hint in enumerate(action.get("hints", [])):
                yield from check_hint(hint, context, f"{location}.hints[{index}]")
