// ABOUTME: Selenium tests for Research Assistant view.
// ABOUTME: Covers spec §7 — threads, model selector, prompts, citations.

import { By } from "selenium-webdriver";
import { expect } from "chai";
import { getDriver, navigateTo, screenshot } from "./helpers.js";

describe("Research Assistant", function () {
  before(async function () {
    await navigateTo("/research");
    await screenshot("research_page_loaded");
  });

  it("page heading is Research Assistant", async function () {
    const driver = getDriver();
    const h1 = await driver.findElement(By.css("h1"));
    await screenshot("research_heading");
    expect(await h1.getText()).to.equal("Research Assistant");
  });

  it("starts without demo research threads", async function () {
    const driver = getDriver();
    const cards = await driver.findElements(By.css("main aside > ul > li"));
    await screenshot("research_empty_threads");
    expect(cards).to.have.length(0);
  });

  it("model selector asks for configuration without the sidecar", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("research_model_selector");
    expect(text).to.include("Select a model (configure in Settings)");
  });

  it("new thread button exists", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("research_new_thread_button");
    expect(text).to.match(/new thread/i);
  });

  it("prompt textarea exists", async function () {
    const driver = getDriver();
    const textareas = await driver.findElements(By.css("textarea"));
    await screenshot("research_prompt_textarea");
    expect(textareas.length).to.be.greaterThan(0);
  });

  // BYOK is not selectable in the built app, so Research hides the hosted-model API key prompt.
  it("hides the hosted models API key prompt in the built app", async function () {
    const driver = getDriver();
    const page = await driver.findElement(By.css("main"));
    const text = await page.getText();
    await screenshot("research_api_key_notice");
    expect(text).to.not.match(/hosted models unlock/i);
    expect(text).to.not.match(/api key/i);
  });

  it("creating and selecting a thread activates its conversation", async function () {
    const driver = getDriver();
    const newThread = await driver.findElement(By.xpath("//main//button[normalize-space(.)='New Thread']"));
    await newThread.click();
    const card = await driver.findElement(By.xpath("//main//aside//button[contains(.,'Untitled research thread')]"));
    await card.click();
    await screenshot("research_new_thread_active");
    expect(await card.getText()).to.match(/draft/i);
    const message = await driver.findElement(By.css("main .message-assistant"));
    expect(await message.getText()).to.include("Ready whenever you are.");
  });

  it("submitting empty prompt does nothing", async function () {
    const driver = getDriver();
    await navigateTo("/research");
    // The thread created above is selected; wait for messages to render
    await new Promise((r) => setTimeout(r, 500));

    // Ensure textarea is empty by clearing via JS to guarantee v-model sync
    const textarea = await driver.findElement(By.css("#research-question"));
    await driver.executeScript(
      "arguments[0].value = ''; arguments[0].dispatchEvent(new Event('input', { bubbles: true }));",
      textarea,
    );
    await new Promise((r) => setTimeout(r, 200));

    await screenshot("research_empty_prompt_before");

    // Count existing messages
    const messagesBefore = await driver.findElements(
      By.css(".message-user, .message-assistant"),
    );
    const countBefore = messagesBefore.length;

    // Click "Start Research" button
    const sendBtn = await driver.findElement(
      By.xpath("//button[contains(text(),'Start Research')]"),
    );
    await sendBtn.click();
    await new Promise((r) => setTimeout(r, 500));
    await screenshot("research_empty_prompt_after");

    // Count messages after — should be unchanged
    const messagesAfter = await driver.findElements(
      By.css(".message-user, .message-assistant"),
    );
    expect(messagesAfter.length).to.equal(countBefore);
  });
});
