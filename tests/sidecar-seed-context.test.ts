// ABOUTME: Tests for seedContext in src/api/sidecar.ts.
// ABOUTME: Verifies the context reaches invoke("api_call") as a POST to the chat's context route.

import { invoke } from "@tauri-apps/api/core"
import { seedContext } from "../src/api/sidecar"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe("seedContext", () => {
  it("posts the text to the chat's context route", async () => {
    vi.mocked(invoke).mockResolvedValue({ id: "m-1" })

    await seedContext("chat-1", "Clause one.")

    expect(vi.mocked(invoke).mock.calls[0]).toEqual([
      "api_call",
      { method: "POST", path: "/chats/chat-1/context", body: { text: "Clause one." }, params: null },
    ])
  })
})
