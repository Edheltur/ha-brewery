[Русский](../ru/installation.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Installation and dashboards

You need Home Assistant (HA) 2026.11.0 or later and administrator access. Supported HA versions include Marketplace. You do not need a separate HACS installation.

1. Open Brewery under **Settings → Marketplace**. If it is missing, choose **Add from link**, enter `Edheltur/ha-brewery` and select **Add**. Connect GitHub when prompted for a custom repository. If asked for the type, select integration.
2. Select **Install**. If Brewery setup opens, confirm that you want to add it. Restart HA if prompted.
3. If setup did not open or you closed it, go to **Settings → Devices & services → Add integration → Brewery**. Brewery supports a single entry. See [Marketplace help](https://www.home-assistant.io/integrations/marketplace/).

<a name="permissions"></a>

## HA user permissions

HA users with access to the cards share the catalog. They can plan and run brews, edit eligible log entries, export BeerJSON and see linked fermentation readings. An administrator sets up the integration, deletes entire recipes or batches, and creates or recovers Fermentation links. [HA lists](integrations.md#lists) have their own permissions.

<a name="cards"></a>

## Lovelace cards

In the dashboard editor, select **Add card**. We recommend a separate Panel view for each card. The [shared YAML example](../examples/dashboard.yaml) contains three views. If you already have a `views` list, append the entries to it.

- **Brewery** (`custom:brewery-card`) covers recipes, batches, brew day and reports.
- **Brewery — Current brew** (`custom:brewery-current-brew-card`) opens a single active brew, offers a choice when several are active and shows an empty list when none are running. The report stays open when you finish. You can return to the list even with one active brew.
- **Brewery — Hop packages** (`custom:brewery-hop-packages-card`) opens the hop passport list without opening a recipe or a batch.

<a name="updates"></a>

## Data updates

The catalog loads recipes and batches when opened. HA WebSocket events update the catalog, active brew list and open brew without polling the database, including changes made on other clients. Starting, cancelling or finishing a brew updates the list automatically. On reconnect the card subscribes again and reloads the data. If loading fails, select **Retry**. Only saved changes reach other clients. Drafts stay on your device.

On an open screen, automatic saves and recalculations run in the background. A dash marks a value that is temporarily unavailable. When an explicit action takes at least half a second, its control shows progress. Errors appear immediately. If the hop passport list fails to load, select **Read current passports**. The error stays visible while Brewery retries.

<a name="navigation"></a>

## Navigation and drafts

A Panel view with a single Brewery card automatically supports the system Back button and restores navigation within the browser session.

- `navigation_history: false` disables only system Back. Outside Panel it is off by default. Use `navigation_history: true` to enable it in a dedicated view.
- Outside Panel, set a stable string key on the card to restore the session, for example `navigation_session_key: brewery-catalog`. Give each card in the same view a different key. Without a key, session recovery is off outside Panel.

Session recovery also restores the batch creation and water editing forms, including numeric input and focus. Preview uses neither the live session storage nor its navigation history. Closing the tab or losing the WebView session can discard a draft.

<a name="resources"></a>

## Lovelace resources and upgrades

All cards use one module. In Lovelace storage mode, Brewery registers the resource and updates its URL automatically. If YAML manages your resources, add an entry under `lovelace.resources` with `type: module` and URL `/brewery/frontend/brewery-card.js?v=<version>`. Substitute your installed version, encoding `+` as `%2B`. Update `v` manually after each upgrade.

Save your work before updating. Restart HA after an integration update. When the card detects a newer version, it may [reload the page](../../adr/T15_01-frontend.md#7-поставка-карточки) (technical details in Russian). Unsaved input can be lost.

<a name="removal"></a>

## Removal and backups

**First back up HA, including the configuration and Brewery database.** A BeerJSON export omits the full brew log.

1. Remove Brewery cards from your dashboards.
2. In **Settings → Devices & services → Brewery**, open the entry menu and select **Delete**.
3. To remove the code too, uninstall Brewery in Marketplace and restart HA. Remove any remaining `/brewery/frontend/brewery-card.js` resource from Lovelace if unused. For YAML resources, remove it from the resource configuration.

Recipes, batches and logs remain in `.storage/brewery/brewery.sqlite3` under the HA configuration directory. Adding Brewery again opens the existing database if compatible. Fermentation devices remain separate.

To erase all history after backing up and removing the integration entry, stop HA and delete **only** `.storage/brewery/`. Leave other `.storage` files alone. This is irreversible without a backup. To recover data or roll back a version, restore a compatible HA backup containing the configuration and Brewery database.
