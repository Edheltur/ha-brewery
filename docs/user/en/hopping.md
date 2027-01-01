[Русский](../ru/hopping.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Hopping

**After v1.2.0.** Use **Brewing** in a saved batch to select hops and estimate bitterness. Calculations are optional. If inputs are missing, keep the recipe doses or save a manual plan without a forecast.

The **Hopping** summary on **Brewing** groups effective doses by stage and step and shows the recipe dose when the amount or variety changes. Open **Calculation basis** to see saved aging estimates and details of a previous plan. An accepted range keeps its coverage and reason even when bounds are unavailable. The summary omits the range when none was accepted. After refinement, the target is the forecast at brew start. Restoring the starting plan restores its range.

## Manage hop packages

When the card confirms the package list is empty, it shows **No saved packages**. Users with edit access can add the first passport.

Add **Brewery — Hop packages** to a dashboard or Panel. Select a row to edit it, or use **New passport**. Administrators can delete a passport after confirming. The catalog and the package picker update when another session saves changes or when the connection returns. A passport already assigned to an addition keeps its saved details. If a change could not be verified and you return in the same recoverable card session, read the current passports and confirm that you checked the outcome before making another change.

Use a native Home Assistant tile to open the existing `hops` dashboard view from an ingredients section. The sensor counts registered passports. The English interface displays the count in pieces (`5 pc`), `0 pc` for an empty catalog, and Home Assistant’s unavailable state when the catalog cannot be read. If you renamed the entity or Home Assistant added a suffix, select its actual entity ID in the tile.

```yaml
type: tile
entity: sensor.brewery_hop_packages_count
name: Hops
icon: mdi:hops
tap_action:
  action: navigate
  navigation_path: hops
icon_tap_action:
  action: navigate
  navigation_path: hops
```

## From package to plan

1. Open the **Edit hop plan** pencil next to the **Hopping** heading. The editor groups additions by stage and step and shows the recipe dose beside each addition’s timing. Enter the variety and dose by hand, or select **Choose package**. Use **Replace package** to change the selection, or choose **No package** in the picker to restore the recipe variety and keep the draft dose. Select a row to assign a saved package, or select **New passport** to record one. The pencil in the list opens the passport. Administrators can delete the package from the editor.
2. Copy the name, hop form and alpha acid content (AA) from the label. Leave unknown AA unknown instead of copying a variety average. For aging estimates, check the harvest year, packing and purchase dates, and storage conditions at the retailer and at home.
3. Check the **Dose** for each addition. Volume-based doses keep their recipe units. Select **Adjust** for the additions you want to scale together, then select **Find hop doses**. The resulting grams appear in the draft immediately. You can still edit them by hand.
4. Check the refreshed forecast and select **Save** to record the plan. **Cancel** or Back leaves the previous plan in place. If the batch data changed, select **Check batch state**. If the save could not be confirmed, select **Check save** and wait for the readback.

If the list fails to open, follow the message and select **Read current passports** to retry. If the error persists, press and hold the diagnostic code to select and copy it.

An assigned row shows the variety, known package details, label AA and remaining AA when available. The pencil opens the package picker. The editor estimates aging for the planned brew date in Home Assistant’s time zone. Save the draft to accept the updated forecast after rescheduling.

![Hop plan editor after finding doses](images/hop-plan-editor.png)

Enter the exact calendar day of purchase and the month and year of industrial packaging and retail repacking, when known. If the retail pack gives only a manufacture date, enter its month and year as the repacking date. The estimate picks a representative packaging day within the interval allowed by the actual purchase date and assumes barrier packaging at the shop (SF=0.5). When the repacking date is unknown, the estimate uses industrial storage conditions up to purchase. Open **Calculation basis** in the passport to see those days and assumptions. A new passport uses the Home Assistant date at submission. Editing keeps the original observation date. The variety card shows countries in the interface language when recognized. Selecting a card with one recognized country suggests that country in the draft. You can change or clear it before saving.

Choose the growing country with the Home Assistant picker. For a country with a defined hemisphere, the field is hidden. You can choose a hemisphere manually when it cannot be inferred.

Changes to dry sugar inputs such as lactose invalidate the saved forecast. After an update, older saved forecasts may also require reconfirmation. The editor keeps the saved doses and package assignments when the hop additions still match. Review and save the plan again, or explicitly choose the recipe hops when starting the brew.

The editor keeps the forecast and range while the session and calculation inputs remain current, including during pauses and unrelated Home Assistant updates. If a result is out of date, refresh the calculation or save a manual plan.

The passport and report show the aging factor F with up to four decimal places. Search and Save use the full numeric dose. Use purchase dates or package numbers to tell similar packages apart.


## Interpret IBU estimates

Forecasts and their ranges use a 0.1 IBU step. The recipe author’s target uses whole IBU. Positive values under 0.05 IBU display as <0.1, and an unavailable estimate displays as a dash.

The **Bitterness** section shows the calculated recipe target, the forecast for the current doses, their difference, and the author's estimate. SMPH estimates bitterness 42 days after yeast pitch. For dry lactose, sucrose and dextrose, the model uses the mass, extract yield and addition timing from the recipe. An unknown yield can make the forecast unavailable.

Choose packages to forecast bitterness for those particular hops. When aging is unknown, the search may update doses using label AA. The status identifies that basis and shows the remaining difference from target for a compromise at the mass limit.

After refreshing the forecast, the editor calculates a range for the current doses. The bounds describe raw material scenarios. The editor shows the known reason for an incomplete range and indicates when bounds are unavailable. Use **Calculate IBU range** when a retry is offered. You can save the base forecast while the range is running. A completed range is saved with the forecast that produced it.

<a name="refine"></a>

## Before the first hop addition

Refinement is available on all-grain brews whose process included the action at brew start. Older brews without the action continue normally and keep any accepted doses.

After lautering, while heating the wort or early in the boil, enter the volume, gravity and pH measured before the boil, if available. With a starting forecast and usable readings, select **Refine hop doses** before the first hop addition and before its scheduled time passes. The target is now the forecast from the plan accepted at brew start.

The row below the measurements shows the day-42 target and, when available, the current forecast for the effective doses, including any applied adjustment. A new measurement refreshes the forecast. Check grams and IBU. You can apply the proposal after a pause while the readings are current and the first addition is still ahead. Choose **Apply** or **Keep current doses**. Measurements alone leave the doses unchanged. Until the same cutoff, use **Restore start-plan doses** to undo an accepted adjustment. You can skip refinement. After brewing, compare the plan with the [estimate based on the log](reports.md#ibu).

Open **Calculation inputs** for the volume, gravity, pH and their sources. The action appears below the measurements and shows the reason when unavailable. Both forecasts in a proposal use the same inputs and a beer age of 42 days. **Hop doses refined** shows the accepted forecast separately. A new measurement clears the proposal and preserves accepted doses. You can restore the start-plan doses without a usable measurement while the window is open.

If Home Assistant does not confirm a change, choose **Check saved doses**, even after the window closes. After successfully reading the same revision, you can stop waiting with the previous outcome still unconfirmed. Reconnecting requires a fresh check.

![Target and current forecast before searching](images/brew-hop-current.png)

![Inline comparison of current and proposed hop doses](images/brew-hop-refinement.png)

## Upgrading from an early RC

Early 2.0.0 RC hop passports used a month-only purchase date or a free-text `place` for the growing location. A batch that pins such a passport in its `hop_plan` can become unreadable as a whole. Its brew log, report and BeerJSON export can also become unavailable. Stored records remain on disk. The new version does not automatically delete, migrate or read records in the old format.

Before upgrading, make a backup of your early RC database or export the data you need while it is still accessible. Use a clean Brewery database for the new version.
