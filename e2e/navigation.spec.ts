// ABOUTME: E2e tests for app navigation, sidebar, and route accessibility.
// ABOUTME: Verifies every active route renders its heading and the sidebar links work.
import { expect, test } from "@playwright/test";
import { gotoRoute } from "./helpers";

test.describe("App Shell & Navigation", () => {
  test("root redirects to /review", async ({ page }) => {
    await gotoRoute(page, "/");
    await expect(page).toHaveURL(/\/review/);
  });

  test("sidebar shows all navigation tools", async ({ page }) => {
    await gotoRoute(page, "/review");
    const sidebar = page.locator("aside.sidebar");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByText("Document Review")).toBeVisible();
    await expect(sidebar.getByText("Research")).toBeVisible();
    await expect(sidebar.getByText("Document Draft")).toBeVisible();
    await expect(sidebar.getByText("Translation")).toBeVisible();
    await expect(sidebar.getByText("Settings")).toBeVisible();
  });

  test("sidebar hides empty session and shows version", async ({ page }) => {
    await gotoRoute(page, "/review");
    const sidebar = page.locator("aside.sidebar");
    await expect(sidebar.getByText("Local User")).not.toBeVisible();
    await expect(sidebar.getByText("Rumble", { exact: true })).toBeVisible();
  });

  test("dead Evidence Review link and route are removed", async ({ page }) => {
    await gotoRoute(page, "/review");
    await expect(page.getByText("Evidence Review")).not.toBeVisible();
    await expect(page.getByText("Coming Soon")).not.toBeVisible();
    await gotoRoute(page, "/evidence");
    await expect(page).toHaveURL(/\/review/);
  });

  test("unknown routes redirect to /review", async ({ page }) => {
    await gotoRoute(page, "/nonexistent-page");
    await expect(page).toHaveURL(/\/review/);
    await expect(page.getByRole("heading", { name: "Document Review" })).toBeVisible();
  });
});

test.describe("Route Navigation via Sidebar", () => {
  const routes = [
    { link: "Document Review", heading: "Document Review", path: "/review" },
    { link: "Research", heading: "Research Assistant", path: "/research" },
    { link: "Document Draft", heading: "Document Draft", path: "/draft" },
    { link: "Translation", heading: "Translation", path: "/translation" },
    { link: "Settings", heading: "Settings", path: "/settings" },
  ];

  for (const route of routes) {
    test(`navigates to ${route.path} via sidebar`, async ({ page }) => {
      await gotoRoute(page, "/review");
      const sidebar = page.locator("aside.sidebar");
      await sidebar.getByText(route.link, { exact: true }).first().click();
      await expect(page).toHaveURL(new RegExp(route.path));
      await expect(page.getByRole("heading", { name: route.heading }).first()).toBeVisible();
    });
  }
});
