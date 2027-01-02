[Русский](../ru/brew-day.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Brew day

Start the brew from the [reviewed plan](planning.md). The card shows the current stage, recorded events and available actions. Confirm each operation after carrying it out. Complete the required steps and review any warnings about missing measurements before moving on.

An unavailable action shows its known reason below the action name in place of the usual hint. For example, a pre-boil sample is unavailable if no sample instruments were selected at brew start. If any option in a group is available, the usual hints stay visible. A warning about an unavailable density estimate can still accompany an available manual top-up.

## From preparation to cooling

1. **Preparation.** Check manual additions, weigh ingredients, and condition and mill the grain as planned. Mark the grain, brewery and instruments ready. If using salts, weigh them separately for each vessel and confirm **Add water salts** once all water is ready.

   Open **Brewery ready** to review additions in process order. Mash additions appear after the rests and show the time from mash start or the recipe condition. The boil table shows both times when available. Extract and mead processes show their applicable stages, including mixing.

2. **Heating mash water → Mashing.** The heating cards show the water volume and initial grain charge. If the recipe specifies a heating temperature, it appears below. Refine the actual water volume, mash in and follow the rest schedule. During mashing, use the pH cards and the rest schedule. Record samples and any acid additions.
3. **Lautering and sparging → Pre-boil.** Record the water portions actually added. Once the wort is collected, enter [pre-boil readings](measurements.md#checkpoints). [Refine hop doses](hopping.md#refine) if needed.
4. **Boiling.** Confirm each addition separately. Record any top-up water. Take end-of-boil readings after the final top-up and thorough mixing.
5. **Cooling.** Record additions and wort temperatures. When chilling the entire batch in the kettle, readings near 90, 80, 70, 60 and 50 °C improve the bitterness forecast. You can proceed to transfer with any number of readings, including zero. Confirm the fermenter is ready. The cards show the latest temperature point, its age and the average rate between the first and last points. Waiting after the last point leaves the rate unchanged. Open the history below the graph for the recorded times and temperatures.

The current stage shows measurements and targets together. Mash pH includes the time since the last sample. In the Sparge water section, the Added and Remaining cards show actual, planned and remaining volumes at 20 °C. The portion button shows the addition temperature. The kettle summary crosses out stale gravity and marks estimated volume with ≈. Sample cards preserve the checkpoint, time, original instrument readings and diagnostics.

On the boil screen, “50 min · 21:15” shows the planned time from the start of the boil and the local clock time. Immersion chiller installation uses the same format. The log records when an addition actually happened. Kettle volume and Target volume show the equivalent at 100 °C for comparison with kettle markings. The end-of-boil target includes planned kettle residue.

## What to confirm

- For a regular addition, confirm the displayed dose after adding it. If only the author's timing is available, track the moment yourself. Correct the actual amount or time in the [log](reports.md).
- In new all-grain batches, sugar, lactose, honey and malt extracts with a mass and a supported addition stage need individual confirmation, even when added at mash-in. Without confirmation, dependent estimates remain unknown and the export retains the original plan with an explanation.
- **After v1.2.0.** A reference row for a manual addition gives the batch dose and recipe condition during preparation and brewing. These rows have no separate confirmation.

**After v1.2.0.** The notes icon to the right of the title opens the full notes from the recipe snapshot. The header also contains the mash, sparge and boil profile notes. Rest descriptions are available beside schedule entries. **Finish reading** takes you back to where you opened the notes. On a narrow card, the Back button is shown as an arrow. Use the batch plan for current amounts.

## Wort preparation with mix, heat, and boil

These instructions apply to extract brewing after v1.2.0. Record dry or liquid extract against its recipe position. With pre-hopped extract, follow the author’s conditions. An absent IBU estimate remains unknown.

For mead, confirm honey and juice doses against their recipe positions. Check the author’s timing for fruit, juice, spices and nutrients. Additions scheduled after preparation appear for reference.

- Record actual main-water portions during preparation and record planned dilution water as a separate operation. Manual top-up records the actual amount added, even when a calculation is unavailable. For a top-up from the prepared reserve, select **Water from reserve**.
- Confirm whether each grain is suitable for steeping and enter the temperature and duration for this brew. Grain entries with the same name are distinguished by their recipe position. After heating the water, steeping, and removing the grain, mark the steep as complete.
- In heat, check the elapsed time, planned duration, and target temperature. Record the initial cooling temperature manually when needed.
- Use **Create portion** before measuring. Select that portion on the SG, volume, top-up, and fermenter forms. Portions with the same name have distinct numbers in the selector. Rename a portion or correct a reading's association in the journal. After heat treatment and planned changes, confirm comparability with the final OG, including any deliberately skipped additions. The calculation requires both readings to be fresh after the last composition change or top-up. Pitching yeast ends recommendations for that portion. Measure SG and volume again after boiling or heat treatment. After a transfer, measure the wort in the receiving vessel. Record kettle residual separately.
- For wort prepared directly in a fermenter, record the preparation there. If you moved the wort, record the actual transfer.

<a name="transfer"></a>

## Transfer to fermenters

The transfer screen shows total transferred volume, plan and kettle residue at 20 °C. The total is unknown until every transfer has both a volume and a temperature. A new transfer clears the current residue from the summary until it is measured again. Each transfer has its own card with the original readings, yeast and optional Fermentation action. Sample cards show OG and pH when available, along with instrument readings and diagnostics. Correct saved records in the log.

1. Select **Measure OG sample** if you have a representative sample. Use **Add transfer** for each fermenter. Give it a name and enter volume and temperature if measured.
2. Select the yeast actually pitched when recording the transfer or use **Record yeast** on that transfer later. Each transfer takes one yeast entry from the recipe. Check the pitch time. Record kettle residue after the final transfer if known.
3. **Finish brew day** requires at least one transfer and a yeast pitch for every transfer. [Linking Fermentation](integrations.md#fermentation) is optional. Finishing opens the [report](reports.md).

For direct preparation, record yeast on the fermenter preparation. You need at least one preparation or transfer, with a yeast pitch for each fermenter.

## Mineral water

For mineral water, import a BeerJSON 3 recipe with type `soda`. Plan one volume of reverse-osmosis water and accept the mineral profile when the recipe specifies one. Prepare the water, container and instruments, dissolve the planned salts, and record volume and temperature. Cooling is optional. Once the water is ready, use the Carbonation tab for a forced session. The Weiss estimate is available for pure water with a known CO₂ fraction. Mineral blends such as Rokada support manual pressure, temperature and CO₂ records. The export keeps the recipe carbonation target, while the actual settings stay in the session.

For schorle, import a `soda` recipe with a positive volume of ready-to-use pasteurized juice in `fermentable_additions`. For a 5 L batch with a 1:1 ratio, scale the 1 L recipe by setting the water charge to 2.5 L. The juice scales to 2.5 L. Accept any mineralization for the water charge, then confirm the juice under **Mixing the drink**. Measure the finished drink at 20 °C if you want to use that reading for carbonation. The exported recipe preserves the component doses and nominal volume, with the finished measurement in its notes. Forced sessions for mixtures with juice support manual pressure, temperature and gas records. Numerical recommendations for schorle are unavailable at any CO₂ fraction.

The recipe heading carries the same glass from the catalog through batch planning and the report. Bubbles on the schorle, mineral water, and mead icons indicate a positive carbonation target in the recipe. A started batch keeps the glass and carbonation indication from its pinned recipe.

Use clean equipment and pasteurized juice. Keep the drink refrigerated. Accidental fermentation can increase pressure even without added yeast.

For water without juice, choose the finished water composition at completion. Enter the target CO₂ fraction as an assumption and record actual fractions separately for the initial balance or final reading. Leave a field blank when the gas composition is unknown. Without a target fraction, the mass estimate is unavailable. Without a final fraction, the final carbonation estimate is unavailable. You can still record the actual CO₂ mass. Editing the target fraction preserves the saved estimate and flags it if its inputs differ from the current session.
