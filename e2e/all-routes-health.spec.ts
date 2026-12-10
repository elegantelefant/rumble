// ABOUTME: Router-to-e2e health parity spec covering every active route declared in src/router.ts.
// ABOUTME: Parses routes from router.ts and visits each via gotoRoute() with zero non-Tauri errors.
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { gotoRoute } from "./helpers";

const ROUTER_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "router.ts");

function joinRoutePath(parentPath: string, childPath: string): string {
  if (childPath.startsWith("/")) return childPath;
  if (!parentPath || parentPath === "/") return `/${childPath}`;
  return `${parentPath.replace(/\/+$/, "")}/${childPath}`;
}

function getProperty(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ((ts.isIdentifier(prop.name) && prop.name.text === name) ||
        (ts.isStringLiteral(prop.name) && prop.name.text === name))
    ) {
      return prop.initializer;
    }
  }
  return undefined;
}

function collectActiveRoutes(routesArray: ts.ArrayLiteralExpression, parentPath: string): string[] {
  const routes: string[] = [];

  for (const element of routesArray.elements) {
    if (!ts.isObjectLiteralExpression(element)) continue;

    const pathExpr = getProperty(element, "path");
    if (!pathExpr || !ts.isStringLiteralLike(pathExpr)) continue;

    const rawPath = pathExpr.text;
    const fullPath = joinRoutePath(parentPath, rawPath);

    // Skip catch-all or parameterized patterns (e.g. "/:pathMatch(.*)*").
    if (fullPath.includes(":") || fullPath.includes("*")) continue;

    const childrenExpr = getProperty(element, "children");
    if (childrenExpr && ts.isArrayLiteralExpression(childrenExpr)) {
      routes.push(...collectActiveRoutes(childrenExpr, fullPath));
      continue;
    }

    const hasRedirect = getProperty(element, "redirect") !== undefined;
    const hasComponent =
      getProperty(element, "component") !== undefined ||
      getProperty(element, "components") !== undefined;

    if (hasComponent && !hasRedirect) {
      routes.push(fullPath);
    }
  }

  return routes;
}

function extractActiveRoutesFromRouter(routerPath: string): string[] {
  const sourceText = readFileSync(routerPath, "utf-8");
  const sourceFile = ts.createSourceFile(routerPath, sourceText, ts.ScriptTarget.Latest, true);
  let extracted: string[] = [];

  function visit(node: ts.Node) {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "routes" &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      extracted = collectActiveRoutes(node.initializer, "");
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return extracted;
}

function isBenignTauriError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("__tauri__") || lower.includes("tauri") || lower.includes("invoke");
}

const activeRoutes = extractActiveRoutesFromRouter(ROUTER_PATH);

test("discovers active routes from src/router.ts including /setup", () => {
  expect(activeRoutes.length).toBeGreaterThan(0);
  expect(activeRoutes).toContain("/setup");
  expect(activeRoutes).toContain("/review");
});

for (const routePath of activeRoutes) {
  test(`route ${routePath} loads via gotoRoute with zero non-Tauri errors`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    await gotoRoute(page, routePath);
    await page.waitForLoadState("networkidle");

    expect(new URL(page.url()).hash).toBe(`#${routePath}`);

    const realErrors = errors.filter((e) => !isBenignTauriError(e));
    expect(realErrors).toEqual([]);
  });
}
