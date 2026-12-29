const assert = require("node:assert/strict");

module.exports = (route) => ({
  targets: {
    summary: { selector: ".summary-grid", properties: ["width", "font-size"] },
    report: { selector: ".report", properties: ["width"] },
  },
  async open(page, url, language, dark) {
    const params = new URLSearchParams({
      batch: "completed",
      nonGrainReport: route,
      lang: language,
    });
    if (dark) params.set("dark", "");
    await page.goto(new URL("?" + params, url).href);
    const card = page.locator("brewery-card");
    await card.locator(".batches ha-list-item-button").first().click();
    const reportButton = card.getByRole("button", {
      name: await page.evaluate(() => fixture.message("brew.report.title")),
      exact: true,
    });
    const brewingReport = card.locator("#batch-panel-technology .batch-actions > ha-button");
    await card.locator(".batch-actions > ha-button").first().waitFor({ state: "attached" });
    if (await brewingReport.count()) await card.locator("#batch-tab-technology").click();
    await reportButton.click();
    const report = card.locator(".report");
    const limitations = report.locator(".report-limitations ha-expansion-panel #summary");
    await limitations.click();
    return {
      card,
      async check() {
        const volume = report.locator(".summary-grid > div").first();
        const messages = await page.evaluate(() => [
          fixture.message("brew.report.physical_transfer"),
          fixture.message("process.stages.boil.title"),
          fixture.message("process.stages.cooling.title"),
          fixture.message("process.stages.heating.title"),
          fixture.message("brew.report.final_volume_missing"),
          fixture.message("brew.report.subjects.added_water"),
          fixture.message("brew.report.subjects.heat_end_volume"),
          fixture.message("brew.report.conclusions.final_og"),
          fixture.message("brew.report.subjects.transfer_volume"),
        ]);
        assert.match(await volume.innerText(), /20/);
        if (route === "split") {
          assert.doesNotMatch(await volume.innerText(), /19/);
          assert.equal(await report.locator(".fermentation-row").count(), 2);
          assert.ok(await report.getByText(messages[4], { exact: true }).isVisible());
        } else {
          assert.match(await volume.innerText(), /19/);
        }
        assert.equal(
          await report.getByText(messages[0], { exact: true }).count(),
          route.startsWith("transfer") ? 1 : 0,
        );
        if (route === "transfer") {
          assert.match(
            await report
              .getByText(messages[0], { exact: true })
              .evaluate((node) => node.nextElementSibling.textContent),
            /12/,
          );
        }
        assert.equal(
          await report.getByRole("heading", { name: messages[1], exact: true }).count(),
          0,
        );
        assert.equal(
          await report.getByRole("heading", { name: messages[2], exact: true }).count(),
          route === "heat" ? 1 : 0,
        );
        assert.equal(
          await report.getByRole("heading", { name: messages[3], exact: true }).count(),
          route === "heat" ? 1 : 0,
        );
        const reasons = await report.locator(".report-limitations").innerText();
        assert.ok(reasons.includes(messages[5]));
        if (route === "heat") {
          assert.ok(reasons.includes(messages[6]));
          assert.ok(reasons.includes(messages[7]));
        }
        if (route === "transfer-missing") {
          assert.ok(reasons.includes(messages[8]));
          assert.equal(
            await report
              .getByText(messages[0], { exact: true })
              .evaluate((node) => node.nextElementSibling.textContent.trim()),
            "—",
          );
        }
        assert.ok(await report.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      },
    };
  },
});
