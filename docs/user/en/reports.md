[Русский](../ru/reports.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Log, report and export

The report opens when you finish brewing. To return later, select the completed batch under **Batches** and choose **Brewing → Brew report**. Back returns to the previous tab and scroll position. **Batch details** opens **Overview**.

## Correct recorded events

Open **Log**, find the entry and choose an available action. For example, correct the amount and time of an addition. The time must fall within that stage. You cannot move stage transitions in the log or clear a prerequisite for a transition already made. Check the updated report after editing.

The report is read-only. Compare actual results, elapsed times, volume balance, efficiency and the pH, gravity, boil and cooling charts. Use the metrology section to compare instruments. Check the timeline against the log. **Analysis limitations** explains which missing records prevent individual results from being calculated.

For extract and mead, the report shows initial and final water-to-ingredient ratios and compares measured output at 20 °C with the planned volume. The final ratio includes recorded reserve use. Juice is excluded from the water total. Each portion needs a usable volume after its last change and before pitching. When any portion lacks this reading, the batch total stays unknown.

If you deliberately skip a remaining planned water charge, confirm the final composition for each portion after its last addition and before pitching. The report then uses the recorded water. A confirmed gravity reading can still establish OG for one portion when its volume is missing. **Analysis limitations** explains why a result is unavailable. Readings from different portions remain in the measurement tables, with a message in place of a combined graph or cooling rate.

<a name="ibu"></a>

## Bitterness estimates

**After v1.2.0.** Compare the [planned forecast](hopping.md) with the estimate based on recorded additions and measurements at the same beer age (42 days). Both values are modeled. Check the calculation basis and any warnings about a partial estimate. The model excludes first wort hopping, whirlpool additions and dry hopping.

Dry sugar additions use confirmed masses and timing from the log. The estimate can be unavailable if a dose or its volume contribution is unknown.

If a completed brew has enough saved inputs but no estimate yet, select **Calculate IBU** when available. For a temporary failure, use **Retry IBU calculation**. Editing a package record leaves the brew's original snapshot intact.

<a name="export"></a>

The report compares recipe, planned, and actual hop doses in steps of 0.1 g. Small nonzero doses, zero, and missing values stay distinct. The log, fact editor, and export retain the original precision.

## History and export

- In a recipe, select **Export BeerJSON**.
- In the batch menu, use **Export batch plan as BeerJSON** or, after completion, **Export refined BeerJSON**. Check the notes for retained plan values and incomplete records.
- To repeat a completed brew with adjustments, select **Create recipe from batch** and give it a new name. The original recipe and history are preserved.

Compatibility is checked against the pinned BeerJSON schema. Other calculators may interpret fields differently. Exports omit the full log. For recovery, use an [HA backup](installation.md#removal).

<a name="delete"></a>

## Delete a batch

An administrator can delete a planned, cancelled or completed batch. Cancel an active brew first. On **Overview**, open the additional actions menu, select **Delete batch** and check the name and date before confirming.

**Deletion permanently removes the batch, log and measurements.** The recipe, other batches, HA lists and Fermentation devices and data remain. A pending device setup can no longer be linked to the deleted batch. If HA does not acknowledge deletion, wait for the card to check the batch state before trying again.

## Extract and mead batch export

A finished extract or mead batch uses the final comparable volume across all fermenters, measured before pitching. For example, a 12 L transfer followed by a 7 L dilution and a final reading of 19 L exports 19 L. If the final volume is incomplete, the export retains the batch plan and explains why. Added water uses the complete recorded amount, including the reserve actually used, or falls back to the plan with an explanation. Compatible recorded ingredient doses update their original positions. Export and **Create recipe** use the same rules and preserve the original recipe.

BeerJSON retains a positive boil duration. For heat or mix, review the preparation notes and confirm the mode again when planning a new batch.

Recorded water gets a calculated profile only where the journal identifies the prepared vessel and the accepted profile is complete. A manual top-up without a known source leaves the overall composition unknown. The report still gives the recorded total. Distinct profiles are kept separate, and a missing potassium value remains unknown.
