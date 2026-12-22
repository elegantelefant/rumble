// ABOUTME: Selenium tests for Translation view.
// ABOUTME: Covers spec §8 — language selectors, translate action, history.

import { By } from "selenium-webdriver";
import { expect } from "chai";
import { getDriver, navigateTo, screenshot } from "./helpers.js";

describe("Translation", function () {
  before(async function () {
    await navigateTo("/translation");
    await screenshot("translation_page_loaded");
  });

  it("page heading is Translation", async function () {
    const driver = getDriver();
    const h1 = await driver.findElement(By.css("h1"));
    await screenshot("translation_heading");
    expect(await h1.getText()).to.equal("Translation");
  });

  it("starts without demo translation history", async function () {
    const driver = getDriver();
    const jobs = await driver.findElements(By.css("main aside > ul > li"));
    await screenshot("translation_empty_history");
    expect(jobs).to.have.length(0);
  });

  it("offers target language and model selectors while detecting the source automatically", async function () {
    const driver = getDriver();
    const selects = await driver.findElements(By.css("main select"));
    await screenshot("translation_target_dropdown");
    expect(selects).to.have.length(2);
    const options = await selects[0].findElements(By.css("option"));
    const values = await Promise.all(options.map((option) => option.getAttribute("value")));
    expect(values).to.deep.equal(["en", "es", "fr", "de", "zh"]);
  });

  it("source text area exists", async function () {
    const driver = getDriver();
    const textareas = await driver.findElements(By.css("textarea"));
    await screenshot("translation_source_textarea");
    expect(textareas.length).to.be.greaterThan(0);
  });

  it("translate button exists", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("translation_translate_button");
    expect(text).to.match(/translate/i);
  });

  it("draft quality warning is visible", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("translation_draft_quality_warning");
    expect(text).to.match(/draft|quality|disclaimer/i);
  });

  it("jurisdiction disclaimer is visible", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("translation_jurisdiction_disclaimer");
    expect(text).to.match(/jurisdiction|legal|accuracy|not.*substitute/i);
  });

  it("translation output is read-only", async function () {
    const driver = getDriver();
    const output = await driver.findElement(By.css("main textarea[readonly]"));
    await screenshot("translation_readonly_output");
    expect(await output.getAttribute("readonly")).to.not.be.null;
  });
});
