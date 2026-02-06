const { test, expect } = require("@playwright/test");

test("フォーム送信の型変換が期待通り", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "runtime-vite");
  const requestPromise = page.waitForRequest("**/api/form-types");
  let payload = null;

  await page.route("**/api/form-types", async (route) => {
    const request = route.request();
    payload = request.postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true })
    });
  });

  await page.goto("/acceptance/form-types.html");
  await page.fill('input[name="name"]', "Alice");
  await page.fill('input[name="score"]', "12.5");
  await page.fill('input[name="dob"]', "2026-02-05");
  await page.selectOption('select[name="tags"]', ["a", "b"]);
  await page.click('button[type="submit"]');

  const request = await requestPromise;
  expect(request).toBeTruthy();

  expect(payload).toMatchObject({
    name: "Alice",
    age: null,
    score: 12.5,
    agree: false,
    role: null,
    status: null,
    tags: ["a", "b"]
  });
  expect(typeof payload.dob).toBe("string");
  expect(payload.dob).toContain("2026-02-05");
});
