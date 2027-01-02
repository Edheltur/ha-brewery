async function control(card, selector, match = () => true) {
  const deadline = performance.now() + 12000;
  while (performance.now() < deadline) {
    const node = [...(card.shadowRoot?.querySelectorAll(selector) ?? [])].find(match);
    if (
      node?.getClientRects().length &&
      !node.disabled &&
      node.getAttribute("aria-disabled") !== "true"
    ) {
      await node.updateComplete;
      return node;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw Error(`Gallery setup could not find ${selector}`);
}

export async function setupScene(card, setup) {
  if (setup === "preparation") {
    const panel = await control(card, ".operations ha-expansion-panel", (candidate) =>
      candidate.querySelector("table.addition-program.mash"),
    );
    if (!panel.expanded) panel.shadowRoot.querySelector('[part="summary"]').click();
    await control(card, "table.addition-program.mash");
  }
  if (setup === "measurement") {
    const measure = await control(card, 'ha-button[id$="-measurement:wort"]');
    await customElements.whenDefined("ha-radio-group");
    measure.click();
    const destination = await control(card, 'ha-radio-option[value="measure_end_volume"]');
    const group = destination.closest("ha-radio-group");
    group.value = destination.value;
    group.dispatchEvent(new Event("change", { bubbles: true }));
    await control(card, "form ha-input");
  }
  if (setup === "new-session") {
    const start = await control(card, 'fieldset.carbonation ha-button[variant="brand"]');
    start.click();
    const forced = await control(card, 'fieldset.carbonation [data-choice="forced"]');
    forced.click();
    const continuous = await control(card, 'fieldset.carbonation [data-choice="continuous"]');
    continuous.click();
    await control(card, "fieldset.carbonation form");
  }
  if (setup === "hop-editor" || setup === "hop-search") {
    const edit = await control(card, ".hop-editor-trigger");
    edit.click();
    await control(card, ".editor .dose");
    if (setup === "hop-search") {
      const search = await control(card, ".hop-search");
      search.click();
      await control(card, ".recommendation");
    }
  }
}
