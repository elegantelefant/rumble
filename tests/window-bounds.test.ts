// ABOUTME: Pins the main window's default and minimum size in tauri.conf.json.
// ABOUTME: Below the minimum the 288px sidebar crushes the two-column views.

import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const config = JSON.parse(readFileSync(resolve(__dirname, "../src-tauri/tauri.conf.json"), "utf-8"))
const [mainWindow] = config.app.windows

describe("main window bounds", () => {
  it("opens at 1200x800", () => {
    expect([mainWindow.width, mainWindow.height]).toEqual([1200, 800])
  })

  it("cannot be resized below 960x640", () => {
    expect([mainWindow.minWidth, mainWindow.minHeight]).toEqual([960, 640])
  })
})
