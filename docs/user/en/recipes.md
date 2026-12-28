[Русский](../ru/recipes.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Recipes

## Import or replace a recipe

1. Use an external editor to prepare a file that conforms to the [BeerJSON 3.0.0 schema](../../../custom_components/brewery/schemas/vendor/beerjson/UPSTREAM.md). Include a recipe in `beerjson.recipes`. Brewery requires at least one yeast entry in `ingredients.culture_additions` even when the schema allows you to omit it.
2. In an empty catalog select **Import recipe**. Otherwise select **Import** next to **Recipes**. Choose a file. A single recipe opens directly. If there are several, choose one. A schema error in another entry can prevent the whole file from loading.
3. Open the recipe and check ingredients, quantities, brewing method and mash schedule. You can view a recipe with unsupported mash steps, but cannot plan a brew from it. See [scope](README.md#scope).
4. To replace a recipe, open it, choose **Update from BeerJSON** and confirm. The catalog keeps the current revision. [Export](reports.md#export) the previous one first if you need it. A rejected import leaves your data intact.

After a replacement, check planned batches, scaling and water. An explicitly selected local water target is retained. Brews already started keep their snapshots. An administrator can delete a recipe once no planned batch refers to it.

For a matched BJCP Mead 2026 style, the recipe, batch plan and report use the catalog name in English or Russian. A different author name remains visible. Style diagnostics use the published ranges for the matched style.

## Read the ingredient list

**After v1.2.0.** In **Ingredients**, **Per unit** shows grain bill percentages and other additions per liter of the original wort volume in the fermenter. Packs, dimensionless quantities and the author's reference water agents retain their original quantities. An incomplete grain bill or unsuitable volume also leaves affected amounts unchanged. Check diagnostics for the reason.

Select **Original** to see the author's quantities. Both views show the original batch volume and known addition details. Weigh ingredients using the [individual batch plan](planning.md).

In **Water profile**, the custom profile check updates when you change an ion target or reconnect to Home Assistant. During routine Home Assistant updates, the current result and any expanded deviations stay visible. You can save a valid profile even if the check reports deviations or is unavailable.

## Diagnostics and notes

**After v1.2.0.** Expand **Recipe diagnostics** below the targets. Distinguish a planning or start restriction from a manual step, missing calculation inputs or a target outside the BJCP style range. A style deviation alone does not block brewing. Ranges also appear alongside the targets. A successful read with no messages hides the section. Replacing the recipe refreshes diagnostics.

In **Recipe notes**, open the group you need. The button at the end of a long section collapses it and returns you to its heading. On [brew day](brew-day.md), notes are also available beside the relevant operations.
