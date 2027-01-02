[Русский](../ru/planning.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Batch planning

The batch opens on **Overview**, where you can open a recipe created from the batch. The Overview menu shows available actions for BeerJSON export, recipe creation and deletion. **Ingredients** contains the batch composition. Use **Brewing** for preparation tasks, readiness checks and starting or reopening the brew. Use **Fermentation** to check each recorded fermenter and continue its Home Assistant setup. Open the **Carbonation** tab for sessions in a completed batch. On a phone, scroll the tab strip to the right.

The batch heading shows its name and style or beverage type. **Brewing** shows the scheduled time before the brew starts and the recorded times after it starts. To reschedule a planned brew, select the pencil beside its date. Finish any open technology edits before changing the date.

![Batch navigation with Brewing selected](images/batch-tabs.png)

Use the section icons to find your place as you scroll through **Brewing**. Select the **Preparation tasks** heading to expand the list.

Open the recipe, select **Plan a batch**, enter the planned start and supply any missing water volumes. Select **Create batch**. The initial scale factor is ×1. Valid suggestions from the recipe, including zero, may be hidden during creation. Check them under **Brewing** in the saved batch.

In **Batch metrics**, switch between **Recipe** and the recorded fermenters. For a fermenter, the card shows the linked fermentation’s original gravity, current or final gravity, and estimated alcohol. A dash marks an unavailable reading. Bitterness comes from the recipe in **Recipe** mode. For a fermenter, or when there are no recorded portions, it shows the accepted batch forecast when available and identifies the source. The bitterness range and target are on **Brewing**. Recipe diagnostics still refer to the saved recipe.

![Batch metrics with the first fermenter selected](images/batch-metrics.png)

## Fermentation

The tab shows **No fermenters** until a transfer or direct preparation in a fermenter is recorded.

Open **Fermentation** in the batch after recording a transfer or preparing wort directly in a fermenter. Each portion shows its recorded volume when available. Linked devices supply fermentation metrics and temperature when available. Administrators can set up or recover a link for each fermenter.

<a name="extract"></a>

## Plan an extract batch

**After v1.2.0.** Open **Brewing → Wort preparation** in the saved batch. A positive boil duration in the recipe selects boiling. Otherwise choose mixing, heat treatment or boiling and confirm the mode. Enter a whole number of seconds for heat treatment or boiling and a target temperature for heat treatment. **Cancel** restores the saved selection and values. Review and confirm the mode again if the recipe changes.

Plan main and dilution water separately. Every extract mode requires a positive main water volume at start. Dilution water and reserve can be zero. A saved zero main volume keeps the batch planned even when dilution or reserve is positive. A reserve is independent and only actual top-ups consume it. Water-based scaling requires a known positive original total of main and dilution water. A recipe with unknown original water can still be planned manually.

<a name="mead"></a>

## Plan a mead batch

Choose mixing, heat treatment or boiling in **Brewing → Wort preparation**, using the same mode controls as for extract. Softening honey for mixing is part of preparation. If the recipe has no boil duration, select the route explicitly.

For a cyser or pyment using juice as the liquid base, the recipe needs a positive juice volume. Set main water to 0 L and select **Confirm juice as the liquid base**. Dilution and reserve are separate. A 0/0/0 plan needs no mineralization. With 0/0/2 and a water target, calculate mineralization for the 2 L reserve. Juice stays out of the water total. Water scaling requires a known positive original water volume.

Use the functional mead water profiles when offered for the recipe’s BJCP Mead 2026 style. Choose a profile for the intended purpose or enter your own target. An omitted potassium target and an explicit 0 mg/L target have distinct meanings.

<a name="water"></a>

## Prepare grain and water

1. Check the water target in the recipe. For reverse-osmosis water, choose a profile or enter concentrations in mg/L. After changing the target, recheck all planned batches using that recipe.
2. In the batch, open **Brewing → Water preparation**. Check mash water, sparge water and reserve in liters at 20 °C. If you plan to skip sparging, enter 0 L of sparge water. A blank field does not mean zero.
3. To adjust ingredient amounts, enable **Scale recipe**. Change one volume whose original value was positive. For example, increasing mash water from 20 to 25 L gives a scale factor of ×1.25. Review the other volume and the recipe comparison. The reserve stays independent. Switching scaling off restores the original doses and leaves water volumes independent. Use **Restore original water volumes** to reset both.
4. With a target set, select **Set up mineralization**. Select the salt forms you have. Check the automatically calculated doses for mash and sparge water, including the reserve, and any deviations from target. Match each salt form to its label. Avoid adding the author's reference doses twice. Concentrations are estimates. Recalculating an accepted plan with the same result leaves it unchanged. If the proposed doses differ, the editor shows the accepted and proposed amounts before you save.
5. Select **Save water preparation** to accept the current calculation. Check deviations even if you can start the brew. Changing volumes or targets may require a new calculation. Without a target you can start without mineralization.

**After v1.2.0.** The water editor accepts an **Expected kettle residue**. A target of 25 L in the fermenters plus 3 L left behind gives a planned post-boil kettle volume of 28 L at 20 °C. The editor shows these two volumes for the current draft before you save. While a new scale is pending, the volumes are hidden. This field neither adds water nor rescales the recipe. Leave it blank if unknown. Enter 0 only for a known zero residue.

## Before you start

- In **Brewing**, select grain for milling, the moistening percentage, chiller and pre-chiller. Check the target pH range for a cooled sample. Set up [hopping](hopping.md) if needed.
- Under **Ingredients → Shopping list**, review the scaled quantities. Adjust the quantity to buy or exclude an item. The list includes grain, flakes, lactose, other extract sources, hops, yeast and additions such as vanilla. It excludes water and water treatment salts and acids. You can [send shopping items](integrations.md#lists) before accepting mineralization.
- **After v1.2.0.** Diagnostics on **Overview** refer to the saved plan. Saving manual water volumes clears the input reminder. Scaling still needs both original volumes with at least one positive. If prompted, select **Recalculate scale** and confirm the plan to refresh diagnostics. Fermentation and packaging notes are also available here.

Once you’ve checked the plan, open **Overview** and select **Start brew**. Choose your [measuring instruments](measurements.md) in the form that opens. Select **Start brew** again to confirm. At that point, Brewery takes a snapshot of the recipe, process, water plan and instruments.

From then on, notes come from the snapshot and overview diagnostics only flag its targets outside BJCP ranges. Use the batch plan for quantities and targets. [Continue to brew day](brew-day.md).
