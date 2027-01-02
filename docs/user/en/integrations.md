[Русский](../ru/integrations.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Integrations

<a name="lists"></a>

## Shopping and preparation tasks

- **Shopping.** In a [saved batch](planning.md), open **Ingredients → Shopping list**, select items and choose **Add to shopping list (N)**. You need an accessible HA Shopping list. Once the list is available in **More actions**, choose **Open shopping list**. If HA did not confirm an item, use **Check to-do lists** beside the warning. It opens the target list when accessible, or the To-do page otherwise. The uncertain item stays locked. The check still refers to the original destination after you send other items. You can send the remaining items.
- **Preparation.** In a planned batch, open **Brewing → Preparation tasks**, select the items you need and choose **Add tasks**. For example, collect reverse-osmosis water according to the plan or add the task to freeze ice for the pre-chiller. Start freezing ice about three days before brewing.

If sending takes more than half a second, the pressed Add or Retry button shows a spinner. The form blocks duplicate sends as soon as the request starts. A shopping retry keeps the previous error visible while awaiting the result.

If the shared Local to-do list doesn’t exist yet, ask an administrator to send the first preparation tasks. Brewery creates the list under the name **Пивоварение** (Russian for “Brewing”), even when HA is in English. Anyone with permission to manage the list can then send tasks. The HA system language determines the task text and how water volumes are formatted.

Adding a task does not mark it complete. Rescheduling a brew leaves existing tasks unchanged. Edit them in HA.

If only some items failed, retry just those rows. If the response was lost, check the HA list first. Retrying can create duplicates.

<a name="fermentation"></a>

## Link a fermenter to Fermentation

You need [Fermentation](https://github.com/Edheltur/ha-fermentation) installed, a RAPT Pill with its SG sensor enabled and HA administrator permissions. You can finish brewing without a link and create it later.

1. In the batch, open [**Fermentation**](planning.md#fermentation) and select **Create fermentation** for the saved [transfer or direct preparation](brew-day.md#transfer). For an older unnamed transfer, enter a name in the log first. Brewery opens the Fermentation page in HA with a prepared request.
2. Select **Add** on that request. Check the suggested name, any initial readings and the delay before observation starts. The default is 10 minutes after creation. You can change the delay and edit or clear the suggested description. It includes available details for the portion and the stored estimate of factual bitterness at day 42.
3. Select the RAPT Pill and confirm setup. For several fermenters, repeat these steps for each fermenter.

For mead, Fermentation can receive initial SG, raw °Bx and the pinned WCF from the same suitable sample. A usable hydrometer reading supplies SG when both readings are present. The recommended WCF = 1 is a working approximation for unfermented must.

For brews with portion identifiers, a new setup form omits the initial SG if a top-up or addition to the same portion was logged or corrected to the time of yeast pitching and the event order is unknown.

If the form is open, select **Continue setup**. After confirming, return to the batch tab. Brewery checks once for the device created for that portion and recovers its link. Use the available manual action if the check or recovery fails.

**The link is permanent.** Each saved transfer or direct preparation can create one device. You cannot select an existing device, unlink it, replace it or create it again for the same fermenter record. A representative final sample can supply the same initial gravity to several fermenters filled from one kettle if the wort composition stayed the same. Brewery leaves initial gravity blank if it cannot establish that the sample represents the fermenter. Recovering a request keeps the original proposal. If you explicitly cancel the open form and start it again, Brewery uses the current applicable sample. Later log corrections do not change data already saved in Fermentation.

The **Fermentation** tab and the brew report read HA entity states as Fermentation and its sources update them. You can open the device if authorized. An unavailable reading or device leaves the value missing. **No data** does not mean zero or remove the link.

[Gas Management](https://github.com/Edheltur/ha-gas-management) tracks CO₂ independently. Brewery can read the latest permitted CO₂ balance for comparison. Gas Management receives no updates or deductions from Brewery.

<a name="spunding"></a>

## Track spunding valves

**After v1.2.0.** Open **Settings → Devices & services → Brewery** as an administrator and choose **Add spunding valve**. Each valve has its own device and two entities. Enter a name and optionally fill in **Rated pressure**, **Opening pressure** (the current valve setting), and **Gauge reading**. Use the valve’s entry in Brewery to reconfigure or delete it. When Brewery reloads after you change a valve, the active brew list refreshes on the existing dashboard connection.

- Edit **Spunding setpoint** in HA or use `number.set_value` to record the setting you made on the physical valve.
- To enter a reading, open **Developer tools → Actions**, choose **Record spunding gauge reading** (`brewery.record_spunding_pressure`), and target the valve’s **Manual gauge reading** sensor. The sensor shows the latest entry and its server timestamp. An initial reading receives the time when you add the valve.

HA entity control permissions apply. Enter gauge pressure in bar from 0 to 10 in increments of 0.01. Zero is a valid entry. Leave unknown initial values blank. If the pressure exceeds the declared maximum, the entity attributes show a warning and HA accepts the entry. Establish the system’s allowable pressure separately.

HA restores both values independently of Recorder. Recorder can show their history when enabled for these entities. The values are manual records. Brewery records these values in the batch when the valve has an active carbonation assignment.

<a name="carbonation"></a>

## Record forced carbonation

The Carbonation tab explains how to unlock carbonation before the brew is complete. A completed batch with an empty list shows **No carbonation sessions**.

Open the **Carbonation** tab of a completed batch. Choose **New session** and a method. For forced carbonation, choose the delivery mode next. Water and schorle start at mode selection. Fill in the preparation form and select **Start**. For historical data, open **More actions** and choose **Record a completed session**. Adjust the recipe target and check the volume if you are carbonating one portion. A manual volume or an explicitly cleared volume stays in the draft when you switch methods. Priming requires an explicit portion volume for its estimate. You can use forced carbonation with a manual beer temperature and no selected equipment.

In continuous mode, confirm the connection and move from carbonating to Checking. In periodic mode, choose **Start resting**. Enter any known pressures before and after the charge, temperature, and the actual supply state in the same form. Select disconnected after physically disconnecting the regulator. Explicitly select the current stage for an older active session.

In **Checking**, record the pressure and its measurement temperature when available. **Finish** completes the session directly. Continuing, repeating a charge, or finishing without a pressure reading for this visit to Checking prompts for confirmation. A reading of 0 bar counts. Completion keeps the latest eligible reading’s time and source and uses its temperature when available. Add a note after finishing. For water and schorle, enter the optional actual final CO₂ fraction on the Checking screen. Leave it blank if unknown.

The list shows the portion or vessel first, with status and available details below. A record marked **Start unknown** can be viewed or deleted by a user with sufficient rights. Its recorded end time is shown when available. Expand the equipment group when choosing a valve or temperature sensor in the creation form.

The list shows the method, delivery mode, and known volume and target. An active session shows its current stage and time since the latest entry when known. A completed session shows its end time.

During preparation, Back returns to the preceding step with the draft. Leaving for the list clears the draft. Once the session starts, Back returns directly to the list. Switching tabs returns to the batch list position and discards any unsubmitted carbonation draft. Wait for writes to finish before leaving. If the result is uncertain, read the saved data and confirm the review before submitting again.

![Carbonation tab with an active session and a completed session](images/carbonation-sessions.png)

Select a row to open the corresponding session. Expand the calculation basis in the session where available. To delete a session or fact, check the selected record in the Home Assistant confirmation dialog.

An active process shows the time since entering the current stage separately from total session duration. Record the readings for that stage using the action rows. The bottom row offers the available transitions. At Checking, choose **Finish** or continue the current process. The bottom **More actions** menu opens **Charts**, **Journal**, and **Equipment** on separate pages when applicable. Use **Back** to return to the same portion. Extra readings and the calculation basis remain available from the session.

Pressure, temperature and, for spunding, SG share the session timeline. Each chart needs numeric values at two distinct, known times or a setpoint over a non-zero interval. Sparse values are shown as text. A saved sensor temperature with an unknown HA update time, and the pressure estimate based on it, do not count toward that threshold. On a chart supported by other data, they appear as labeled markers at the event time. For a saved final reading, the pressure marker uses the check time and the temperature marker uses the HA update time when available. Tap a point or open the chart values to see the readings.

Record regulator settings, disconnections, gauge readings and CO₂ additions as they happen. A disconnection ends the regulator trace until the next setting. A CO₂ addition appears as a timed event even without pressure readings. If you have an assigned spunding valve, use **Record through Home Assistant** for the current setpoint or gauge reading. Native HA changes also go into the current assignment. If the assignment changes while a command waits to be recorded, HA rejects it. Check the assignment before retrying. Corrections in the session history leave the valve’s current values alone.

You can change the valve or beer-temperature sensor during the session. The temperature chart uses Recorder for each assignment interval. Manual facts remain in the batch even if a device or Recorder history is removed. The active summary uses the latest eligible manual temperature or assigned sensor update and shows its source and time. The selected sensor shows when it is waiting for its first update or is unavailable. The journal shows HA update time separately when it differs from the event time. Open **Equipment** to see each device type, the start and end of its assignment, and which assignment is active. Sessions with identical visible details have a short label to distinguish them. A pressure reading keeps its own temperature for calculating deviation. Forced carbonation and spunding use the pressure and temperature from the current check as final readings. The completed summary shows the estimate assuming equilibrium when both final readings are available. The final snapshot keeps the time of the original check and remains available if you later correct or delete the journal entry. Use the original recipe target for BeerJSON export.

For a current reading, the form shows the assigned sensor’s latest available temperature and reading time. You can enter the temperature manually. For a historical reading, enter the time in HA’s time zone and add the temperature if known. For a new manual pressure reading or setpoint, the form shows the valve assigned at the entered time. When editing an interval, enter an unambiguous date and time in the HA time zone. A blank, nonexistent, or ambiguous new time blocks saving. After a revision conflict, read the saved session and reopen the form before making changes again. Older sessions without a start time are available to view and explicitly delete.

On **Charts**, switch between pressure and temperature, or select SG for spunding. The time range stays the same as you switch. Explicit corrections to final pressure or temperature are shown separately, without the original measurement time or source.

Choose **Open journal**. All three methods show recorded stage transitions. Forced carbonation and spunding also show recorded facts. Going back from a fact editor or saving a correction returns to that journal. In the entry’s **More actions** menu, select **Correct reading** or **Correct entry**. **Delete entry** and **Delete session** open distinct confirmations. The journal uses the HA time zone and shows a shared date for same-day entries. For entries across several days, each event shows its own date. For a CO₂ addition, the journal shows any known gauge pressures before and after the addition.

In an active or completed forced session, open **CO₂ mass balance**. Enter the target temperature and carbonation, confirm the same beer volume or enter separate volumes, and select the source for initial dissolved CO₂. Initial equilibrium requires actual initial pressure and beer temperature under pure CO₂ (fraction 1). Expand **Headspace** for gas-phase inputs and leave unknown values blank.

Choose **Calculate estimate** and then **Save estimate** to store the inputs and result. Reopening restores the saved inputs. After any edit, calculate again to save or compare a new estimate. The full estimate uses signed changes in both beer and headspace. With incomplete gas-phase data and known initial dissolved CO₂, the signed liquid change is a partial estimate and does not bound the full requirement. You can save the partial estimate and its reason explicitly.

Use the temporary cylinder picker to compare a full estimate with the last known remaining mass if its initial beer volume and target match the session. The picker is read-only and the age of the physical reading is unknown. Theoretical estimates exclude purging, leaks and CO₂ produced by fermentation.

To record measured consumption, choose **Record actual mass** in the active session’s **More actions** menu or on the completed session’s **Actual total supplied CO₂** card. Enter the mass in grams and choose **Save actual mass**. Zero is valid. The existing estimate and journal are retained.

<a name="spunding-sessions"></a>

## Record spunding

In a completed batch, open the **Carbonation** tab and start a **Spunding** session. Enter the carbonation target and beer temperature or explicitly select its sensor. The equilibrium gauge pressure is available without a valve or fermentation integration. It is a model estimate for the stated temperature. Observe the vessel's working pressure and use independent overpressure protection.

For gravity context, select the linked fermentation of this portion explicitly. The current ha-fermentation SG feed cannot establish when the Pill physically took a sample, even if HA has reported a fresh timestamp. The card shows the linked SG with its source and a freshness warning. The value is read-only. Record a manual SG 20/20 and its measurement time when a suitable reading is unavailable. Use an already normalized value. The editor performs no optical correction and gives no SG or FG threshold for closing the valve.

Confirm the valve setup to start spunding. Use a setting already recorded for the current assignment, record a new one manually, or confirm setup with the setting left unknown. Use **Record through Home Assistant** to update the valve entity. Keep the same session through cooling and record beer temperature, measured pressure and valve setting as separate facts.

In **Checking**, record the pressure and its measurement temperature when available. **Finish** completes the session directly. Continuing spunding or finishing without a pressure reading for this visit to Checking prompts for confirmation. A reading of 0 bar counts. Completion keeps the latest eligible reading’s time and source and uses its temperature when available. Add a note after finishing. To resume a legacy session, explicitly select its current stage. If you then top up with bottled CO₂, start a separate **Forced carbonation** session.

When starting a new session, select the active fermentation for that portion to suggest its beer temperature sensor. You can choose a different sensor or clear the selection. Home Assistant timestamps for cached readings do not establish when the physical sample was taken.

Open a current or closed spunding session to see SG points within the matching fermentation interval. The chart shows available Home Assistant history, complete hourly averages from before the detailed history, and separate manual SG 20/20 readings from the session. If the link, read permission, or Recorder history is unavailable, manual readings are still visible. Recorder retention limits the available history.

Summaries and charts follow the Home Assistant number format. Dissolved CO₂ uses 0.1 vols, pressure 0.01 bar, temperature 0.1 °C, and SG four decimal places. The added primer mass displays in 0.1 g steps, with the original precision available for editing. Small nonzero CO₂ mass changes keep their sign. The gas shortage warning compares full values and can appear when the displayed gram amounts match.

<a name="priming"></a>

## Record carbonation with priming sugar

Choose **Priming** after selecting **New session** in a completed batch. Use the transfer volume as a hint and enter the volume of this portion. Select the primer and fermentation status. For residual CO₂, record a manual measurement or estimate, choose a representative temperature from atmospheric fermentation, or enter measured beer temperature and gauge pressure for closed fermentation. Use evidence from the same portion before priming. If its time is too late, the editor displays the latest allowed time in the HA time zone, including seconds. If the calculation confirms zero grams because the residual CO₂ exceeds the target after fermentation, the editor says no primer is required. With unknown fermentation status the same estimate applies only if fermentation has finished. Cooling after fermentation and a pressure setpoint cannot supply those readings.

The dose is shown for the entered portion when there is enough evidence. Unknown fermentation status makes the estimate conditional. When fermentation is still in progress or the primer is **Other**, you can record the actual mass manually. In the active or completed session, use **Record added mass** or **Correct added mass** to update the fact. The calculation and its inputs remain available in the session details. Finish manually and add a note afterward if needed. The calculation assumes complete fermentation of the primer and covers only dissolved CO₂.

With a valid calculation, enter the amount of beer poured into one bottle or pick 0.33, 0.45, 0.5, 0.75 or 1 L. The estimate appears during preparation and primer addition. The volume stays in the current view. Use scales suited to the displayed dose.

Start the session and choose **Confirm primer addition** after adding the primer. Enter the total mass if known. This confirmation starts the conditioning timer. Open **Check** to assess the result and choose **Continue conditioning** or **Finish** and add a note afterward if needed. You can enter or correct the total mass later, including after finishing. The saved calculation, stage and addition time are preserved. When resuming an existing active session, choose its current stage. If the addition time is unknown, it stays unknown.

Before saving, the editor shows the residual CO₂ and its source. Changing the source clears its evidence fields, while keeping the portion volume and target. Use evidence from no later than the session start. If the evidence is unavailable, choose **Unknown** to record the session manually.
