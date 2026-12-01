import { expect, test, type Page } from "@playwright/test";
import { E2E_ADMIN_TOKEN } from "../../playwright.config";

// Montréallion 2.0 step 10: the console pages render and their main actions work end to end.
test.describe("admin console 2.0 (Postgres only)", () => {
  test.skip(!process.env.DATABASE_URL, "needs DATABASE_URL");
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "shared DB state: desktop only"));

  async function login(page: Page) {
    await page.goto("/admin/login");
    await page.getByTestId("admin-reviewer").fill("E2E");
    await page.getByTestId("admin-token").fill(E2E_ADMIN_TOKEN);
    await page.getByTestId("admin-login").click();
    await expect(page.getByTestId("dashboard-totals")).toBeVisible();
  }

  test("new pages need a session", async ({ page }) => {
    for (const path of ["/admin/submissions", "/admin/data", "/admin/ai"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/admin\/login/);
    }
  });

  test("dashboard, filters, edit a translation, queue a refresh, AI settings, unknown answers", async ({ page }) => {
    test.setTimeout(90_000);
    await login(page);
    await expect(page.getByTestId("dashboard-categories").locator("li").first()).toBeVisible();
    await expect(page.getByTestId("dashboard-sources").locator("li").first()).toBeVisible();

    // Filter approved transit questions, open one, edit its French prompt, then put it back.
    await page.goto("/admin/questions?status=approved&category=transit&difficulty=easy");
    const question = page.getByTestId("question-row").first();
    await expect(question).toBeVisible();
    await question.click();
    const fr = page.getByTestId("edit-prompt_fr");
    const original = await fr.inputValue();
    await fr.fill(`${original} [e2e]`);
    await page.getByTestId("edit-save").click();
    await expect(page.getByTestId("admin-msg")).toHaveText("Saved.");
    await expect(page.getByTestId("admin-status")).toHaveText("Approved");
    await expect(page.getByText(`${original} [e2e]`).first()).toBeVisible();
    await page.getByTestId("edit-prompt_fr").fill(original);
    await page.getByTestId("edit-save").click();
    await expect(page.getByTestId("admin-msg")).toHaveText("Saved.");

    // Queue a refresh of a source (fulfilled by the scheduled ingestion job, not by the web server).
    await page.goto("/admin/data");
    const row = page.getByTestId("source-row").filter({ hasText: "wikipedia" });
    await row.getByTestId("source-refresh").click();
    await expect(page.getByTestId("admin-msg")).toHaveText("Saved.");
    await expect(row.getByTestId("source-queued")).toBeVisible();

    // AI settings: save a budget, see it in effect, then go back to the environment defaults.
    await page.goto("/admin/ai");
    await expect(page.getByTestId("ai-key")).toBeVisible();
    await page.getByTestId("ai-budget").fill("1.5");
    await page.getByTestId("ai-save").click();
    await expect(page.getByTestId("admin-msg")).toHaveText("Saved.");
    await expect(page.getByTestId("ai-effective")).toContainText("1.50");
    await page.getByTestId("ai-budget").fill("");
    await page.getByTestId("ai-save").click();
    await expect(page.getByTestId("admin-msg")).toHaveText("Saved.");

    await page.goto("/admin/submissions");
    await expect(page.getByRole("heading", { name: "Unknown answers" })).toBeVisible();
  });
});
