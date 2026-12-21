const { mechanical } = require("./semantics.cjs");

function prepareMechanical(plan, names, base, head, registry) {
  if (plan.mechanical === undefined) return null;
  const reconstruction = mechanical(base, head, plan.mechanical, registry);
  const ids = new Set(reconstruction.replacements.map(({ id }) => id));
  const reasons = [];
  if (
    ids.size !== reconstruction.replacements.length ||
    [...ids].some((id) => typeof id !== "string" || !id.trim())
  )
    reasons.push("Mechanical replacements need unique IDs");

  const assignments = [];
  for (const [scenario, options] of Object.entries(plan.scenarios ?? {})) {
    if (options.change || options.changes?.length)
      reasons.push(`Scenario has a non-mechanical effect: ${scenario}`);
    const assigned = options.mechanicalIds ?? [];
    if (!Array.isArray(assigned) || new Set(assigned).size !== assigned.length) {
      reasons.push(`Invalid mechanical assignment: ${scenario}`);
      continue;
    }
    if (assigned.length && !names.includes(scenario))
      reasons.push(`Assigned scenario was not selected: ${scenario}`);
    for (const id of assigned) {
      if (!ids.has(id)) reasons.push(`Unknown mechanical replacement: ${scenario} / ${id}`);
      else assignments.push({ scenario, id });
    }
  }
  for (const id of ids) {
    if (!assignments.some((assignment) => assignment.id === id))
      reasons.push(`Unassigned mechanical replacement: ${id}`);
  }
  for (const name of names) {
    if (!assignments.some(({ scenario }) => scenario === name))
      reasons.push(`No mechanical replacements assigned to scenario: ${name}`);
    const selected = new Set(
      assignments.filter(({ scenario }) => scenario === name).map(({ id }) => id),
    );
    const triples = reconstruction.replacements
      .filter(({ id }) => selected.has(id))
      .flatMap(({ selector, computed, token }) =>
        computed.map((property) => JSON.stringify([selector, property, token])),
      );
    if (new Set(triples).size !== triples.length)
      reasons.push(`Computed consumer evidence is reused across replacements: ${name}`);
  }
  return { reconstruction, assignments, reasons };
}

function scenarioMechanical(packageA, name) {
  if (!packageA) return null;
  const ids = new Set(
    packageA.assignments.filter(({ scenario }) => scenario === name).map(({ id }) => id),
  );
  if (!ids.size) return null;
  return {
    eligible: packageA.reconstruction.eligible,
    replacements: packageA.reconstruction.replacements.filter(({ id }) => ids.has(id)),
  };
}

function finishMechanical(packageA, variants, pairs, failures) {
  const coverage = packageA.assignments.map(({ scenario, id }) => {
    const missing = variants.filter((variant) => {
      const match = pairs.filter(
        (pair) =>
          pair.scenario === scenario && JSON.stringify(pair.variant) === JSON.stringify(variant),
      );
      return (
        match.length !== 1 ||
        match[0].failures.length ||
        !match[0].assessment?.evidence.some((entry) => entry.spec.id === id && entry.passed)
      );
    });
    return {
      scenario,
      id,
      expected: variants.length,
      passed: variants.length - missing.length,
      missing,
    };
  });
  const complete =
    packageA.reconstruction.eligible &&
    !packageA.reasons.length &&
    !failures.length &&
    coverage.length > 0 &&
    coverage.every(({ missing }) => !missing.length);
  return { ...packageA, coverage, level: complete ? "A" : "B/C" };
}

module.exports = { prepareMechanical, scenarioMechanical, finishMechanical };
