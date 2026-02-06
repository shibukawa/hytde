const { test, expect } = require("@playwright/test");
const path = require("node:path");
const fixtureA = path.join(__dirname, "..", "fixtures", "upload-a.txt");

test("file input submits as multipart", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "runtime-vite");

  await page.route("**/api/form-multipart", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true })
    });
  });

  await page.goto("/acceptance/form-multipart.html");
  await page.fill('input[name="title"]', "Report");
  await page.locator('input[type="file"]').setInputFiles(fixtureA);

  const requestPromise = page.waitForRequest("**/api/form-multipart");
  await page.click('button[type="submit"]');
  const request = await requestPromise;
  const contentType = request.headers()["content-type"] ?? "";
  expect(contentType).toContain("multipart/form-data");
});
