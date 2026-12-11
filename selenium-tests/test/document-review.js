// ABOUTME: Selenium tests for Document Review view.
// ABOUTME: Covers spec §5 — upload zone, sessions, chat workspace.

import { By } from "selenium-webdriver";
import { expect } from "chai";
import { getDriver, navigateTo, screenshot } from "./helpers.js";

describe("Document Review", function () {
  before(async function () {
    await navigateTo("/review");
    await screenshot("review_page_loaded");
  });

  it("page heading is Document Review", async function () {
    const driver = getDriver();
    const h1 = await driver.findElement(By.css("h1"));
    await screenshot("review_heading");
    expect(await h1.getText()).to.equal("Document Review");
  });

  it("does not claim confidentiality when the host mode is unknown", async function () {
    const driver = getDriver();
    const badges = await driver.findElements(By.css("main .badge-trust"));
    await screenshot("review_unknown_mode");
    expect(badges).to.have.length(0);
  });

  it("file upload drop zone is visible", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("review_drop_zone");
    expect(text).to.match(/drag|drop|browse|upload/i);
  });

  it("starts without demo document sessions", async function () {
    const driver = getDriver();
    const cards = await driver.findElements(By.css("main li button"));
    await screenshot("review_empty_sessions");
    expect(cards).to.have.length(0);
    const page = await driver.findElement(By.css("main"));
    expect(await page.getText()).to.include("Select a document session from the left");
  });

  it("custom prompt textarea exists", async function () {
    const driver = getDriver();
    const textareas = await driver.findElements(By.css("textarea"));
    await screenshot("review_custom_prompt_textarea");
    expect(textareas.length).to.be.greaterThan(0);
  });

  it("does not expose a follow-up input without a session", async function () {
    const driver = getDriver();
    const inputs = await driver.findElements(By.css("#document-question"));
    await screenshot("review_no_active_chat");
    expect(inputs).to.have.length(0);
  });

  it("API surface toggle is hidden in the built app", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("review_api_surface_toggle");
    expect(text).to.not.include("API surface");
  });

});
