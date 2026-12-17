import { expect, test } from "./support/fixtures";
import { gotoApp, selectTable, urlParam, waitForIdle } from "./support/helpers";

test("clicking a cell's filter button composes and submits an exact-match filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const firstStatusCell = page.locator("#tbody tr").first().locator('td[data-col="status"]');
  const value = await firstStatusCell.locator(".cell-text").textContent();
  await firstStatusCell.hover();
  await firstStatusCell.locator(".filter-eq").click();

  await expect(page.locator("#filter")).toHaveValue(`status = '${value}'`);
  const statusCells = page.locator('#tbody td[data-col="status"] .cell-text');
  await expect
    .poll(async () => {
      const values = await statusCells.allTextContents();
      return values.length > 0 && values.every((v) => v === value);
    })
    .toBe(true);
});

test("undo in the filter box brings back what was typed before a cell's filter button", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const filter = page.locator("#filter");
  await filter.fill("status = 'draft'");
  const firstStatusCell = page.locator("#tbody tr").first().locator('td[data-col="status"]');
  const value = await firstStatusCell.locator(".cell-text").textContent();
  await firstStatusCell.hover();
  await firstStatusCell.locator(".filter-eq").click();
  await expect(filter).toHaveValue(`status = '${value}'`);
  await expect(filter).not.toBeFocused();
  await expect(page.locator("#filter-suggest")).toBeHidden();

  await filter.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(filter).toHaveValue("status = 'draft'");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(filter).toHaveValue(`status = '${value}'`);
});

test("clicking a null cell's filter button composes IS NULL", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const nullAgeButton = page.locator('#tbody td[data-col="age"] button.filter-eq[aria-label="filter by null"]').first();
  await expect(nullAgeButton).toHaveAttribute("aria-label", "filter by null");
  await nullAgeButton.hover();
  await nullAgeButton.click();

  await expect(page.locator("#filter")).toHaveValue("age IS NULL");
  const ageCells = page.locator('#tbody td[data-col="age"] .cell-text');
  await expect
    .poll(async () => {
      const values = await ageCells.allTextContents();
      return values.length > 0 && values.every((v) => v === "∅");
    })
    .toBe(true);
});

test("a value containing a space is quoted in the composed filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  // Product names are "<buzzword> <noun>" (tools/seed-gen) — always
  // multi-word, so the first row is guaranteed to exercise quoting.
  const firstNameCell = page.locator("#tbody tr").first().locator('td[data-col="name"]');
  const value = await firstNameCell.locator(".cell-text").textContent();
  expect(value).toContain(" ");
  await firstNameCell.hover();
  await firstNameCell.locator(".filter-eq").click();

  await expect(page.locator("#filter")).toHaveValue(`name = '${value}'`);
  await expect(page.locator("#error")).toBeEmpty();
  const nameCells = page.locator('#tbody td[data-col="name"] .cell-text');
  await expect
    .poll(async () => {
      const values = await nameCells.allTextContents();
      return values.length > 0 && values.every((v) => v === value);
    })
    .toBe(true);
});

test("a jsonb cell round-trips through the URL as a shareable filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "payments");
  // gateway_response holds the seed's largest jsonb values — the case where
  // click-to-filter puts a substantial value in the address bar. Take the
  // biggest one on the page, not just the first row's.
  const lengths = await page
    .locator('#tbody td[data-col="gateway_response"] .cell-text')
    .evaluateAll((els) => els.map((e) => (e.textContent ?? "").length));
  const cell = page.locator('#tbody td[data-col="gateway_response"]').nth(lengths.indexOf(Math.max(...lengths)));
  await cell.hover();
  await cell.locator(".filter-eq").click();
  await waitForIdle(page); // syncUrl() only runs once loadData() resolves
  await expect(page.locator("#error")).toBeEmpty();

  const applied = await page.locator("#filter").inputValue();
  const url = new URL(page.url());
  expect(urlParam(page, "filter")).toBe(applied);
  expect(url.search).toBe(""); // the view rides the fragment, which no server sees

  await gotoApp(page, url.hash); // the link, opened cold
  await expect(page.locator("#filter")).toHaveValue(applied);
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#tbody tr")).toHaveCount(1);
});

test("a cell over 1 KiB still filters on its value", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "support_tickets");

  // support_tickets.description is the one seeded column past 1 KiB; pick
  // the longest one actually on this page.
  const lengths = await page
    .locator('#tbody td[data-col="description"] .cell-text')
    .evaluateAll((els) => els.map((e) => (e.textContent ?? "").length));
  const longest = Math.max(...lengths);
  expect(longest).toBeGreaterThan(1024); // guards against seed drift
  const long = page.locator('#tbody td[data-col="description"]').nth(lengths.indexOf(longest));
  await long.hover();
  await long.locator(".filter-eq").click();
  await waitForIdle(page);
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#tbody tr")).toHaveCount(1);
});
