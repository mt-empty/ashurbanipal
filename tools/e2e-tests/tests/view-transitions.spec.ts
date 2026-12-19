import { expect, test } from "./support/fixtures";
import { gotoApp, selectTable, waitForIdle } from "./support/helpers";

// A view transition that the next one interrupts is skipped, and its `ready` promise rejects.
// Skipping every transition at once makes that happen on each redraw, not just under a lucky race.
test("a skipped view transition leaves no unhandled rejection", async ({ page }) => {
  await page.addInitScript(() => {
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = ((update: ViewTransitionUpdateCallback) => {
      const transition = start(update);
      transition.skipTransition();
      return transition;
    }) as typeof document.startViewTransition;
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });

  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
  await expect(page.locator('th[data-col="price"]')).toHaveAttribute("aria-sort", "ascending");
  await page.locator("#tbody .record-btn").first().click();
  await expect(page.locator("#record-dialog")).toBeVisible();

  expect(errors).toEqual([]);
});

test.describe("with a slow fade", () => {
  test.use({ realFades: true });

  test("clicks land while the old table fades", async ({ page }) => {
    await gotoApp(page);
    await selectTable(page, "products");
    await page.addStyleTag({ content: "::view-transition-old(*) { animation-duration: 20s !important; }" });
    const fading = () =>
      page.evaluate(() =>
        document
          .getAnimations()
          .some((a) => (a.effect as KeyframeEffect | null)?.pseudoElement?.startsWith("::view-transition")),
      );
    const price = page.locator('th[data-col="price"]');
    await price.click({ position: { x: 6, y: 6 } });
    await expect(price).toHaveAttribute("aria-sort", "ascending");
    await expect.poll(fading).toBe(true);

    await page.locator("#columns-btn").click();
    await expect(page.locator("#columns-pop")).toBeVisible();
    await page.keyboard.press("Escape");
    // Before the click: it starts a fade of its own, which ends this one.
    expect(await fading()).toBe(true);
    await price.click({ position: { x: 6, y: 6 } });
    await expect(price).toHaveAttribute("aria-sort", "descending");
  });
});
