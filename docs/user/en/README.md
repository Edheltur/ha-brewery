[Русский](../ru/README.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Brewery user guide

Start by [setting up the cards](installation.md#cards). The Brewery catalog card takes you through your first brew and the final report. No companion integration is required.

<a name="versions"></a>

## Check your version

This guide describes the branch or tag you are viewing. Match the version installed in Marketplace to a [release](https://github.com/Edheltur/ha-brewery/releases). For **v1.2.0**, see the [original release guide](https://github.com/Edheltur/ha-brewery/blob/v1.2.0/docs/user-guide.md) in Russian.

**After v1.2.0** marks features available in the code alongside this guide but absent from the v1.2.0 tag. These include recipe diagnostics, per-unit quantities, detailed notes, expected kettle residue and hopping calculations. A development branch can still carry the previous release number in the source manifest.

## Contents

1. [Installation and dashboards](installation.md) — permissions, updates, drafts, backups and removal.
2. [Recipes](recipes.md) — import, replacement, ingredients, diagnostics and notes.
3. [Batch planning](planning.md) — scaling, water, grain and shopping.
4. [Hopping](hopping.md) — packages, forecasts and dose adjustments.
5. [Brew day](brew-day.md) — stages, additions and transfers.
6. [Measurements and instruments](measurements.md) — checkpoint samples, corrections and OG.
7. [Log, report and export](reports.md) — corrections, history and batch deletion.
8. [Integrations](integrations.md) — HA lists, Fermentation links and spunding valves.
9. [Troubleshooting](troubleshooting.md) — what to check and how to report a problem.

<a name="examples"></a>

## Ways to use Brewery

- **Repeat a favorite brew.** Create another batch from the same recipe. Scale it and recalculate salt doses for the new water volumes.
- **Investigate low yield.** Record volumes with temperatures, gravity and pH. Check the volume balance, efficiency and agreement between instruments in the report. Save a refined recipe.
- **Compare two yeast strains.** Record one transfer per fermenter. Select the yeast for each transfer and optionally link each to its own Fermentation device.

<a name="scope"></a>

## Scope and limitations

Brew day supports all-grain beer with `infusion`, `temperature` and `sparge` steps. After v1.2.0, it also supports extract beer with mixing, heat treatment or boiling. A successful import alone does not establish that the brew can run. Mead and partial mash workflows remain unavailable.

Brewery has no built-in recipe editor, equipment profiles or automatic water balance. Planned OG, FG, ABV and color come from the recipe. Batch IBU estimates are covered separately. Brewery does not control equipment, fermentation or packaging. See [detailed limitations](../../ha-brewery.md#18-поддерживаемые-возможности-и-ограничения) (Russian).
