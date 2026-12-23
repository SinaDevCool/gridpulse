import { expect, test, type Page } from "@playwright/test";

async function expectNoRootOverflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    .toBe(true);
}

for (const width of [320, 360, 390, 430]) {
  test(`mobile workspace has usable navigation and controls at ${width}px`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(75_000);
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/power-finder");
    await expect(page.locator('link[rel="stylesheet"][media="(max-width: 760px)"]')).toHaveCount(1);
    const views = page.getByRole("group", { name: "Mobile Finder view" });
    await expect(views).toBeVisible();
    await expect(views.getByRole("button", { name: "Map", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.locator("#finder-map-stage")).toBeVisible();
    await expect(page.locator("#finder-controls")).toBeHidden();
    await expectNoRootOverflow(page);
    const filters = views.getByRole("button", { name: "Filters & sites" });
    expect((await filters.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await filters.click();
    await expect(page.locator("#finder-controls")).toBeVisible();
    const save = page.getByRole("button", { name: "Create pipeline site" });
    await expect(save).toBeVisible();
    expect(
      await save.evaluate((element) => parseFloat(getComputedStyle(element).fontSize)),
    ).toBeGreaterThanOrEqual(13);
    await expectNoRootOverflow(page);
    if (width === 390) {
      await page.screenshot({ path: testInfo.outputPath("finder-filters-mobile.png") });
      const returnToMap = page.getByRole("button", { name: "Return to map" });
      await returnToMap.scrollIntoViewIfNeeded();
      await expect(returnToMap).toBeInViewport();
      await returnToMap.click();
      await expect(views.getByRole("button", { name: "Map", exact: true })).toBeFocused();
    } else {
      await views.getByRole("button", { name: "Map", exact: true }).click();
    }
    await expect(page.locator("#finder-controls")).toBeHidden();
    const solution = page.getByRole("button", { name: "Solution: Site Selection", exact: true });
    await solution.click();
    const menu = page.getByRole("navigation", { name: "Choose solution" });
    const menuBox = (await menu.boundingBox())!;
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width + 1);
    await page.keyboard.press("Escape");
    await expect(solution).toBeFocused();
    if (width === 390) await page.screenshot({ path: testInfo.outputPath("finder-mobile.png") });
    await page.goto("/operations?view=overview&window=today&mode=scenario");
    await expect(page.getByRole("navigation", { name: "Power Operations views" })).toBeVisible();
    const trigger = page.getByRole("button", { name: "Show panel", exact: true });
    await expect(trigger).toBeEnabled();
    await trigger.click();
    await expect(page.locator("dialog#operations-inputs")).toBeVisible();
    const drawerBox = (await page.locator("dialog#operations-inputs").boundingBox())!;
    expect(drawerBox.width).toBeLessThanOrEqual(width + 1);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    for (const name of ["Compute & Workloads", "Power & Battery", "Overview"]) {
      await page
        .getByRole("navigation", { name: "Power Operations views" })
        .getByRole("link", { name, exact: true })
        .click();
      await expect(page.getByRole("link", { name, exact: true })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expectNoRootOverflow(page);
    }
    if (width === 390) {
      await page.screenshot({ path: testInfo.outputPath("operations-mobile.png") });
      await page.getByRole("button", { name: /Switch to dark/i }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await expectNoRootOverflow(page);
      await page.screenshot({ path: testInfo.outputPath("operations-dark-mobile.png") });
    }
    for (const route of ["/", "/portfolio", "/data-sources"]) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      await expectNoRootOverflow(page);
    }
  });
}

test("desktop retains the existing open Finder rail and operations workspace", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/power-finder");
  await expect(page.getByRole("group", { name: "Mobile Finder view" })).toBeHidden();
  await expect(page.locator("#finder-controls")).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide map controls" })).toBeVisible();
  const controls = (await page.locator("#finder-controls").boundingBox())!;
  const stage = (await page.locator("#finder-map-stage").boundingBox())!;
  expect(controls.x).toBeLessThan(stage.x);
  await page.setViewportSize({ width: 430, height: 380 });
  await expect(page.getByRole("group", { name: "Mobile Finder view" })).toBeVisible();
  await expect(page.locator("#finder-controls")).toBeHidden();
  await expectNoRootOverflow(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole("group", { name: "Mobile Finder view" })).toBeHidden();
  await expect(page.locator("#finder-controls")).toBeVisible();
  await page.goto("/operations");
  await expect(page.locator("aside#operations-inputs")).toBeVisible();
});
