// ABOUTME: Selenium tests for Settings view.
// ABOUTME: Covers spec §9 — tabs, providers, and workspace storage.

import { By } from "selenium-webdriver";
import { expect } from "chai";
import { getDriver, navigateTo, screenshot } from "./helpers.js";

describe("Settings", function () {
  before(async function () {
    await navigateTo("/settings");
    await screenshot("settings_page_loaded");
  });

  it("page heading is Settings", async function () {
    const driver = getDriver();
    const h1 = await driver.findElement(By.css("h1"));
    await screenshot("settings_heading");
    expect(await h1.getText()).to.equal("Settings");
  });

  describe("tab navigation", function () {
    it("shows the two supported tab buttons", async function () {
      const driver = getDriver();
      const page = await driver.findElement(By.css("main"));
      const text = await page.getText();
      await screenshot("settings_all_tabs");
      expect(text).to.include("Providers");
      expect(text).to.include("Templates");
      // The built app has no Appearance tab: nothing reads those settings.
      expect(text).to.not.match(/appearance/i);
      expect(text).to.not.include("Sync");
      const tabs = await driver.findElements(By.xpath("//main//button[contains(., 'Providers & API keys') or contains(., 'Templates & workspace storage')]"));
      expect(tabs).to.have.length(2);
    });

    it("clicking each tab switches content", async function () {
      const driver = getDriver();

      const storageTab = await driver.findElement(
        By.xpath("//button[contains(.,'Templates & workspace storage')]"),
      );
      await storageTab.click();
      await screenshot("settings_storage_tab_active");
      const page = await driver.findElement(By.css("main"));
      const text = await page.getText();
      expect(text).to.include("Template library");
      expect(text).to.include("Templates folder");
      expect(text).to.include("Workspace path");
    });
  });

  describe("providers tab", function () {
    before(async function () {
      const driver = getDriver();
      const tab = await driver.findElement(
        By.xpath("//button[contains(text(),'Providers')]"),
      );
      await tab.click();
      await new Promise((r) => setTimeout(r, 200));
      await screenshot("settings_providers_tab");
    });

    it("shows the Local Ollama processing mode", async function () {
      const driver = getDriver();
      const page = await driver.findElement(By.css("main"));
      const text = await page.getText();
      await screenshot("settings_providers_ollama");
      expect(text).to.match(/ollama/i);
    });

    it("keeps unavailable hosted processing modes disabled", async function () {
      const driver = getDriver();
      for (const mode of ["byok", "premium"]) {
        const radio = await driver.findElement(By.css(`input[name="backend-mode"][value="${mode}"]`));
        expect(await radio.isEnabled()).to.be.false;
      }
    });

    // BYOK is not selectable in the built app, so neither is adding a provider secret.
    it("shows no provider secret form", async function () {
      const driver = getDriver();
      const page = await driver.findElement(By.css("main"));
      const text = await page.getText();
      await screenshot("settings_providers_local_config");
      expect(text).to.not.include("Add provider secret");
    });
  });

  describe("save", function () {
    it("save button exists", async function () {
      const driver = getDriver();
      const page = await driver.findElement(By.css("main"));
      const text = await page.getText();
      await screenshot("settings_save_button");
      expect(text).to.match(/save/i);
    });
  });
});
