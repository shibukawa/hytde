const { test, expect } = require("@playwright/test");

async function expectNoRequest(page, urlPattern, action) {
  let hit = false;
  const handler = () => {
    hit = true;
  };
  page.on("request", (request) => {
    if (request.url().includes(urlPattern)) {
      handler();
    }
  });
  await action();
  await page.waitForTimeout(300);
  expect(hit).toBe(false);
}

test("required fields block submission until valid", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "runtime-vite");

  await page.route("**/api/form-required", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true })
    });
  });

  await page.goto("/acceptance/form-required.html");

  await expectNoRequest(page, "/api/form-required", async () => {
    await page.click('button[type="submit"]');
  });

  await page.fill('input[name="name"]', "Alice");
  await expectNoRequest(page, "/api/form-required", async () => {
    await page.click('button[type="submit"]');
  });

  await page.fill('input[name="count"]', "3");
  await expectNoRequest(page, "/api/form-required", async () => {
    await page.click('button[type="submit"]');
  });

  await page.fill('input[name="start"]', "2026-02-05");
  await expectNoRequest(page, "/api/form-required", async () => {
    await page.click('button[type="submit"]');
  });

  await page.click('input[name="agree"]');
  await expectNoRequest(page, "/api/form-required", async () => {
    await page.click('button[type="submit"]');
  });

  await page.selectOption('select[name="tags"]', ["a"]);
  await expectNoRequest(page, "/api/form-required", async () => {
    await page.click('button[type="submit"]');
  });

  await page.click('input[name="status"][value="active"]');

  const requestPromise = page.waitForRequest("**/api/form-required");
  await page.click('button[type="submit"]');
  const request = await requestPromise;
  const payload = request.postDataJSON();

  expect(payload).toMatchObject({
    name: "Alice",
    count: 3,
    agree: true,
    tags: ["a"],
    status: "active"
  });
  expect(typeof payload.start).toBe("string");
  expect(payload.start).toContain("2026-02-05");
});
