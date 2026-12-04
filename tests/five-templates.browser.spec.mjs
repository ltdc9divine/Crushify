import { expect, test } from "@playwright/test";

const templates = [
  { id: "our-universe", trigger: "#b-pv", close: "#exit", state: "app" },
  { id: "love-letter", trigger: "#b-pv", close: "#exit", state: "app" },
  { id: "our-memories", trigger: "#asRecipient", close: "#backEdit", state: "recipient" },
  { id: "say-yes", trigger: "#asRecipient", close: "#backEdit", state: "recipient" },
  { id: "distance-means-nothing", trigger: "#viewAs", close: "#backEdit", state: "view" },
];

async function isPreviewOpen(page, template) {
  if (template.state === "app") {
    return page.locator("#app").evaluate((element) => element.classList.contains("rc"));
  }
  return page.locator("body").evaluate(
    (element, state) => element.classList.contains(state),
    template.state,
  );
}

async function protectNetwork(page) {
  const blockedWrites = [];
  const blockedExternal = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "http://127.0.0.1:4185") {
      blockedExternal.push(url.href);
      await route.abort("blockedbyclient");
      return;
    }
    if (request.method() !== "GET" && request.method() !== "HEAD") {
      blockedWrites.push({ method: request.method(), path: url.pathname });
      await route.abort("blockedbyclient");
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "Local browser test has no API backend" } }),
      });
      return;
    }
    await route.continue();
  });
  return { blockedWrites, blockedExternal };
}

test("home page links to all five guest previews", async ({ page }) => {
  const network = await protectNetwork(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  for (const template of templates) {
    await expect(page.locator(`.template-card-link[href^="templates/${template.id}/"]`))
      .toBeVisible();
  }
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth
  )).toBe(true);
  expect(network.blockedWrites).toEqual([]);
});

for (const template of templates) {
  for (const width of [375, 1440]) {
    test(`${template.id} supports editing and keyboard preview at ${width}px`, async ({ page }) => {
      const network = await protectNetwork(page);
      const pageErrors = [];
      const consoleErrors = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text());
      });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/templates/${template.id}/index.html?guest=1`, {
        waitUntil: "domcontentloaded",
      });

      if (width <= 800) {
        const editorTab = page.locator("#tabs [data-v='ed'], #tabs [data-t='editor']").first();
        if (await editorTab.count() && await editorTab.isVisible()) await editorTab.click();
      }

      const firstField = page.locator("input:visible, textarea:visible").first();
      if (await firstField.count()) {
        await firstField.fill("Kiểm thử Crushify ♥");
        await expect(firstField).toHaveValue("Kiểm thử Crushify ♥");
      }

      await expect.poll(() => page.evaluate(() =>
        document.documentElement.scrollWidth <= window.innerWidth
      )).toBe(true);

      const trigger = page.locator(template.trigger);
      await expect(trigger).toBeVisible();
      await trigger.focus();
      await trigger.press("Enter");
      await expect.poll(() => isPreviewOpen(page, template)).toBe(true);
      await page.keyboard.press("Escape");
      await expect.poll(() => isPreviewOpen(page, template)).toBe(false);
      await expect.poll(() => trigger.evaluate((element) =>
        document.activeElement === element
      )).toBe(true);

      await trigger.press("Enter");
      await expect.poll(() => isPreviewOpen(page, template)).toBe(true);
      const close = page.locator(template.close);
      await expect(close).toBeVisible();
      await close.focus();
      await close.press("Enter");
      await expect.poll(() => isPreviewOpen(page, template)).toBe(false);
      expect(pageErrors).toEqual([]);
      expect(network.blockedWrites).toEqual([]);
    });
  }
}
