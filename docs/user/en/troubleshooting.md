[Русский](../ru/troubleshooting.md) · **English** · [Contents](README.md) · [Brewery](../../../README.md)

# Troubleshooting

| Symptom | What to check |
| --- | --- |
| Brewery is missing from Marketplace | Check the HA version, administrator access, GitHub connection and [Add from link](installation.md). If the repository is already listed, open its page. |
| The dashboard editor has no Brewery card | Confirm the Brewery entry exists. Complete any requested restart, reload the page and check the [Lovelace resource](installation.md#resources), especially the URL and version in YAML. |
| Import fails | Check the field at the reported path across the whole file, the [BeerJSON format and yeast entry](recipes.md). Fix the file in an external editor. |
| You cannot plan or start a brew | Check recipe type and mash steps. Review the [plan](planning.md), all three water volumes, scale, grain selection and current salt doses if a target is set. Finish editing the technology settings. |
| Input disappeared after a reload | Check [Panel mode and the session key](installation.md#navigation). Unsaved input does not travel between devices. |
| You are unsure whether a change was saved | Wait for reconnection and a fresh read. Check the catalog, log or HA list before retrying. For Fermentation, [recover the original request](integrations.md#fermentation). |
| There is no IBU forecast | Check your [version](README.md#versions), boil settings, volumes, gravity and [package information](hopping.md). Missing inputs can affect some estimates but leave others available. |
| A report value is missing | Open **Analysis limitations**. Check [checkpoint samples](measurements.md#checkpoints), temperature, timing, additions and transfers. For linked fermentation readings, check HA entity states. |

## If the issue persists

In [GitHub Issues](https://github.com/Edheltur/ha-brewery/issues), include your Home Assistant and Brewery versions, steps to reproduce, expected and actual results and the error message. For card issues, include your browser or HA app version. Remove personal data, addresses and secrets from examples.
