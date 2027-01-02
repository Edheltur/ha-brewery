**English** · **[Русский](README.ru.md)**

[User guide](docs/user/en/README.md) · [Руководство пользователя](docs/user/ru/README.md)

# Brewery

Plan and log all-grain brews in Home Assistant. Import a BeerJSON recipe, scale the ingredients, prepare reverse-osmosis water and follow the brew from mash to yeast pitch. Brewery records what you do. You control the equipment.

<a name="возможности"></a>

- Manage recipes and batches. Send shopping items from the batch’s Ingredients tab and preparation tasks to Home Assistant. The shopping menu opens the list, and a warning offers a direct To-do check if HA did not confirm an item. Since the v1.2.0 release, the development branch has added [hop dose adjustments and package passports with exact purchase dates](docs/user/en/hopping.md). SMPH supports dry sugars such as lactose in all-grain recipes. Compare the day-42 bitterness target and forecast. Finding doses updates the draft immediately. Home Assistant sensor updates preserve the open hop forecast while the session and calculation inputs remain current. The batch summary shows the accepted day-42 forecast, the raw material scenario range and effective doses side by side with any changed recipe doses. Use the pencil beside the Hopping heading to open the plan. The editor begins with the calculated target and current forecast, then lists the additions. The editor groups recipe additions by stage and step and lets you enter a dose manually or assign a package. An assigned row shows the variety, known package details, label AA and remaining AA. The editor calculates the IBU range for current doses after a fresh preview. You can retry it explicitly. Save can use the base forecast while the range is running. Physical performance testing on Raspberry Pi 4 is deferred until after merge and has not been run. The editor estimates aging for the planned brew date in Home Assistant’s time zone. Save the draft to accept an updated forecast after rescheduling. If saved packages fail to load, the picker gives recovery instructions and a diagnostic code you can copy. On all-grain brews whose saved process includes **Refine hop doses**, the row below the measurements shows the target and the current forecast when available. Run the search to compare a proposal inline. Use **Check saved doses** if a dose change remains unconfirmed. Forecasts use a 0.1 IBU step and recipe targets use whole IBU. The summary distinguishes matching hop packages using their saved details.
- In the hop editor, check the calculated bitterness target, current forecast, and any missing inputs. Compare doses when there is a change or an alternative.
- Before the first hop addition, open **Refine hop doses** to compare each dose and the **Before / After / Target** bitterness forecasts in one card. [Brew-day hop refinement](docs/user/en/hopping.md#refine)
- Record additions, temperatures, volumes, gravity and pH. Compare the plan with the brew report, including final volume, extract recovery, charts and instrument readings.
- Unavailable brewing actions show the reason directly below the action name when it is known. [Brew day](docs/user/en/brew-day.md)
- Compare the recipe and recorded fermenters on **Overview**, check **Ingredients**, and use **Brewing** for preparation, start and reports.
- The batch heading shows the style or beverage type. Open **Brewing** to see brew times and reschedule with the pencil beside the planned date. [Batch guide](docs/user/en/planning.md)
- Export BeerJSON or turn a completed batch into a new recipe.
- The development branch supports [extract brewing](docs/user/en/planning.md#extract) with mixing, heat treatment or boiling and a positive main water volume.
- The development branch also supports [mead](docs/user/en/planning.md#mead), including juice-based cyser and pyment. Optical readings in new batches use WCF = 1 as an approximation for unfermented must. Matched BJCP Mead 2026 styles display in English or Russian.
- The development branch also supports [spunding valve records](docs/user/en/integrations.md#spunding) with optional pressure fields and [forced carbonation sessions](docs/user/en/integrations.md#carbonation) and [priming sessions with a per-bottle dose](docs/user/en/integrations.md#priming).
- Forced sessions support a CO₂ mass balance editor with full and partial estimates, plus an editor for actual grams supplied. See [forced carbonation](docs/user/en/integrations.md#carbonation).
- Open the **Fermentation** tab to check each recorded fermenter, review its suggested description and link it on return from Home Assistant. [Batch guide](docs/user/en/planning.md#fermentation)
- Open a carbonation session from the **Carbonation** tab. The list leads with the portion or vessel name and marks records with an unknown start separately. Active rows show the current stage and time since entry when known. To start, choose a method, a delivery mode for forced carbonation, and fill in the preparation form. For water and schorle, start with the delivery mode. The bottom menu opens the journal for every method and equipment and charts for forced carbonation and spunding. Switch quantities to inspect one chart at a time. The journal uses the HA time zone. Carbonation summaries and charts follow the HA number format. The working screen shows the current stage, its elapsed time, measurements and available transitions. Use the bottom menu for charts, the journal and other actions. Active sessions use the latest eligible beer temperature. The equipment page shows assignments, and manual readings and HA updates have separate labels. Completed forced and spunding sessions show the estimate from the final readings. Open the editor to see the full recorded precision. Forced carbonation guides each portion through the chosen CO₂ delivery mode and a repeatable pressure check. Finish directly from Checking. For forced carbonation and spunding, leaving a check without a pressure reading asks for confirmation. [Carbonation guide](docs/user/en/integrations.md#carbonation)
- The development branch supports [spunding sessions](docs/user/en/integrations.md#spunding-sessions) with an equilibrium pressure estimate, manual logging, and setup and checking stages. The linked fermentation can suggest a beer temperature sensor and show SG history alongside manual readings.

Forced carbonation and spunding charts share the session timeline. A chart appears when the metric has readings or estimates at two distinct, known times or a setpoint over a non-zero interval. Sparse readings and final values remain available as text.

In the development branch, automatic saves and recalculations keep the open screen steady. An explicit action shows progress at its control after half a second.

The cards follow your Home Assistant profile language (English or Russian). [Check which features are in your version](docs/user/en/README.md#versions).

<a name="установка"></a>

Mineral water uses the `soda` process and optional forced carbonation. Manual recording remains available when the CO₂ fraction is unknown. See the [brew day guide](docs/user/en/brew-day.md).

Schorle uses the same `soda` process with a separately measured charge of pasteurized juice and optional manual forced carbonation.

The catalog uses a tall glass for schorle, a faceted tumbler for mineral water, and a stemmed tasting glass for mead. Bubbles in these icons indicate planned carbonation.

## Installation

[![Open Brewery in the Home Assistant Marketplace](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=Edheltur&repository=ha-brewery&category=integration)

Requires **Home Assistant 2026.11.0 or later** and an administrator for setup. Open the badge or go to **Settings → Marketplace → Add from link** and enter `Edheltur/ha-brewery`. Connect GitHub if prompted. Select **Brewery → Install** and complete [integration setup](docs/user/en/installation.md). Restart if prompted.

**Upgrading from an early 2.0.0 RC?** An old hop passport pinned in a batch can prevent the entire batch from opening, including its brew log, report and export. Back up or export the data you need before upgrading and use a clean database for the new version. [Details](docs/user/en/hopping.md#upgrading-from-an-early-rc).

<a name="дашборд"></a>

## Dashboard

Add **Brewery** for the catalog. **Brewery — Current brew** gives quick access on brew day, and **Brewery — Hop packages** manages hop passports independently and updates automatically. The card indicates when the package list is empty. Add a [native Hops tile with the passport count](docs/user/en/hopping.md#manage-hop-packages). Select the growing country in the Home Assistant picker. For countries with a defined hemisphere, the form fills it automatically and hides the field. See [setup, Panel example and YAML resources](docs/user/en/installation.md#cards).

<a name="первая-варка"></a>

## First brew

[Import a recipe](docs/user/en/recipes.md), [plan a batch](docs/user/en/planning.md), then [start brewing](docs/user/en/brew-day.md). During preparation, open **Brewery ready** to review additions in process order. Recipe notes are available beside the brew title. The active stage groups measured values, targets and samples in cards. During mash water heating, the water volume and initial grain charge appear side by side. Temperature readings during kettle cooling improve the bitterness forecast and are optional. The cooling screen shows the latest point and the average rate between points. Transfer and sample cards show the measured values and yeast pitch for each transfer. Record each transfer and yeast pitch before finishing. [Review the report](docs/user/en/reports.md) to plan your next brew. Use [gravity correction](docs/user/en/measurements.md#gravity-correction) for boil-down and dilution guidance in all-grain brewing, or to estimate an extract dose in extract brewing and mead, and see [wort preparation](docs/user/en/planning.md#extract) for extract and mead modes.

The boil screen shows volumes at 100 °C and the scheduled clock times for additions.

If dry sugar inputs change, confirm the hop plan again or choose recipe hops at brew start.

Use the section icons on **Brewing** to find the preparation settings.

The preparation checklist includes ice for an enabled pre-chiller on a plan with cooling. When sending shopping items or preparation tasks, the pressed button shows a spinner after 500 ms. A shopping retry keeps the previous error visible while awaiting the result.

<a name="ограничения"></a>

Prepare recipes in an external editor. Supported mash steps are `infusion`, `temperature` and `sparge`. See [scope and limitations](docs/user/en/README.md#scope).

<a name="связанные-интеграции"></a>

## Related integrations

- The [water editor](docs/user/en/planning.md) shows the draft fermenter target and post-boil kettle volume before saving. An equivalent recalculation leaves the accepted plan clean.
- [Fermentation](https://github.com/Edheltur/ha-fermentation) tracks fermentation and can link to individual transfers.
- [Gas Management](https://github.com/Edheltur/ha-gas-management) tracks CO₂ cylinders independently.

<a name="документация"></a>

## Project documentation

[Development](CONTRIBUTING.md) · [Releases](docs/release.md) · [Functional specification](docs/ha-brewery.md) (in Russian)

The [public UI gallery](https://edheltur.github.io/ha-brewery/preview/gallery/) opens the shipped Lovelace card and pinned HA controls with sample data. Its interactions are limited to the fixture scenarios. On narrow screens, open the scenario catalog from the current title and use the profile button for preview settings. On wide screens, the same controls are inline. Build information is under ⓘ.

<a name="лицензия"></a>

## License

The project's own material is released under [MIT-0](LICENSE). Third-party materials, including external catalogs, remain subject to their own terms. See [THIRD_PARTY.md](custom_components/brewery/THIRD_PARTY.md).

The card distributes ApexCharts.js under the [Open-Source Project Exception](https://apexcharts.com/legal/terms/). Use of ApexCharts is governed by the [Apex license](https://apexcharts.com/license/).
