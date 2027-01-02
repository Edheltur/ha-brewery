[Русский](../ru/measurements.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Measurements and instruments

On the batch **Overview** tab, select **Start brew**. In the form that opens, expand the relevant groups under **Measuring instruments** and choose your models. Select **Start brew** again to begin brewing. Your selection is fixed for the entire brew. You need instruments to record samples.

Enter raw readings from the instrument’s scale. Do not substitute planned values for measurements.

## Enter readings

| Instrument | What to record |
| --- | --- |
| AS-2 or AS-3 hydrometer | Select the correct range. Enter the reading in % and the actual sample temperature. Leave the correction to Brewery. |
| SG hydrometer | Enter SG and sample temperature. Vinoferm 013.007.0 and Stevenson Reeves S1500 give an automatic result only at their reference temperature. |
| RHB-32 ATC or KegLand Saber KL25072 | Let the drop and prism reach thermal equilibrium within the 10–30 °C ATC range. Enter only °Bx. Ignore both SG scales on the Saber. |
| pH meter | Cool a sample to 20–25 °C and wait for a stable reading. ATC compensates for electrode response, but the sample's pH itself varies with temperature. |

For unfermented wort, Brewery converts usable gravity readings to SG 20/20. The recommended optical wort correction factor (WCF) for beer is 1.04. New mead batches use WCF = 1 as a working approximation for unfermented must. The log keeps the original °Bx. A suitable hydrometer takes precedence when both readings are present. Do not divide the reading again. Hydrometers use no WCF. A valid raw reading outside the correction range may be saved without a calculated SG. See [measurement rules](../../metrology.md) (Russian).

<a name="checkpoints"></a>

## Checkpoints

- **Volume.** For a standalone measurement, enter volume and liquid temperature. Verify any suggested temperature. Volumes are compared at 20 °C. Transfers can have incomplete readings, but a normalized volume requires both values.
- **Before and after the boil.** Take checkpoint samples at the indicated times. A dilution suggestion for wort above target gravity needs a target OG and fresh volume and gravity readings after the last addition. In **Top up with water**, enter the actual amount and temperature of the added water. Mix and measure again.
- **Cooling.** Record measured temperatures and volume if available. An automatic starting point on the chart is not a measurement. If the starting point is missing, take a temperature reading yourself.
- **Transfer.** Use **Measure OG sample** separately before fermentation. Neither end-of-boil gravity nor the recipe target substitutes for it. With several transfers, a common OG requires a sample representative of all wort from the same kettle with no change in composition. Measure kettle residue separately after the final transfer.

If the latest checkpoint reading is unusable, verify the value and time in the log. Brewery will not automatically substitute an earlier reading.

<a name="gravity-correction"></a>

## Gravity correction

Brewery uses a dissolved-extract mass balance to suggest a water dose. Both current SG and target OG must be within 1.010–1.150 at 20 °C. Water doses round to 0.1 L. A dose below 0.05 L appears as “< 0.1 L” and leaves the entry blank. For extract brewing and mead, a difference of at most 0.001 SG is flagged as close to target. The suggested dose and estimated final volume depend on the readings and the composition of the wort. Mix and measure again after an actual addition.

For all-grain brewing, complete the planned additions and measure gravity and volume again. When gravity is below target, the boil summary shows the volume to boil down to and how much wort to evaporate. Both volumes are shown at 100 °C for comparison with kettle markings. Expected yield loss is stated at 20 °C. When the planned end-of-boil volume is available, the summary shows it and any expected yield loss. Additional boiling after adding hops may change bitterness. Check the result with fresh measurements. For high gravity, the dilution suggestion applies to the current wort before any further evaporation. Within 0.001 SG of target, no correction is needed. **Add extract**, below **Top up with water**, records the name and actual mass of an extract source such as sugar or dextrose.

For extract brewing and mead, when SG is below target, open **Raise gravity** directly below **Top up with water**. Select the portion if prompted, enter the soluble extract percentage of the ingredient as supplied, and choose **Calculate addition**. Use a known value for that ingredient. The calculator estimates a dose in grams and the final volume at 20 °C. Check vessel capacity and stock, record the ingredient name and actual mass using **Add extract** during the boil or **Add ingredient for gravity correction** on other applicable stages, then mix and take both measurements again. The percentage is cleared when you switch portions, update the measurements, or reopen the calculator.

A manual gravity correction requires fresh SG and volume readings. Your previous confirmation that planned additions are complete still applies.
