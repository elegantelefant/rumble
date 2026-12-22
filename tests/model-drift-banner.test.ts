// ABOUTME: Unit tests for ModelDriftBanner.vue covering advisory visibility, copy, refresh, and dismissal.
// ABOUTME: Verifies both prop-driven and shared-store rendering plus dark-safe/em-dash-free copy.

import { readFileSync } from "node:fs";
import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ModelDriftBanner from "../src/components/ModelDriftBanner.vue";
import { listModels } from "../src/api/sidecar";
import { backendMode } from "../src/composables/backendMode";
import { invalidateModels, useModels } from "../src/composables/models";

vi.mock("../src/api/sidecar", () => ({
  listModels: vi.fn(),
}));

describe("ModelDriftBanner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    backendMode.value = "ollama";
    invalidateModels();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders nothing when advisory kind is none or null", () => {
    const empty = mount(ModelDriftBanner, { props: { advisory: null } });
    expect(empty.find('[data-testid="model-drift-banner"]').exists()).toBe(false);

    const none = mount(ModelDriftBanner, {
      props: { advisory: { kind: "none", message: "", pull_command: "" } },
    });
    expect(none.find('[data-testid="model-drift-banner"]').exists()).toBe(false);
  });

  it("renders outdated_or_small advisory with pull command, copy, and refresh controls", () => {
    const wrapper = mount(ModelDriftBanner, {
      props: {
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b for stronger structured legal review.",
          pull_command: "ollama pull qwen3:8b",
        },
      },
    });

    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("Recommended Ollama model available");
    expect(wrapper.text()).toContain("Pull qwen3:8b for stronger structured legal review.");
    expect(wrapper.get('[data-testid="model-drift-command"]').text()).toBe("ollama pull qwen3:8b");
  });

  it("renders embedding_only advisory with chat-model-needed heading", () => {
    const wrapper = mount(ModelDriftBanner, {
      props: {
        advisory: {
          kind: "embedding_only",
          message: "Only embedding models are installed in Ollama.",
          pull_command: "ollama pull qwen3:8b",
        },
      },
    });

    expect(wrapper.text()).toContain("Chat model needed in Ollama");
    expect(wrapper.text()).toContain("Only embedding models are installed in Ollama.");
  });

  it("copies the pull command on click and shows temporary Copied confirmation", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const wrapper = mount(ModelDriftBanner, {
      props: {
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b.",
          pull_command: "ollama pull qwen3:8b",
        },
      },
    });

    await wrapper.get('[data-testid="model-drift-copy"]').trigger("click");
    await flushPromises();

    expect(writeText).toHaveBeenCalledWith("ollama pull qwen3:8b");
    expect(wrapper.emitted("copy")).toEqual([["ollama pull qwen3:8b"]]);
    expect(wrapper.get('[data-testid="model-drift-copy"]').text()).toContain("Copied");

    vi.advanceTimersByTime(2100);
    await flushPromises();
    expect(wrapper.get('[data-testid="model-drift-copy"]').text()).toContain("Copy command");
  });

  it("handles clipboard failure gracefully without throwing", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });

    const wrapper = mount(ModelDriftBanner, {
      props: {
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b.",
          pull_command: "ollama pull qwen3:8b",
        },
      },
    });

    await wrapper.get('[data-testid="model-drift-copy"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("Could not access clipboard.");
  });

  it("dismisses the banner and re-shows if the advisory kind changes", async () => {
    const wrapper = mount(ModelDriftBanner, {
      props: {
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b.",
          pull_command: "ollama pull qwen3:8b",
        },
      },
    });

    await wrapper.get('[data-testid="model-drift-dismiss"]').trigger("click");
    expect(wrapper.emitted("dismiss")).toHaveLength(1);
    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(false);

    await wrapper.setProps({
      advisory: {
        kind: "embedding_only",
        message: "Only embedding models are installed.",
        pull_command: "ollama pull qwen3:8b",
      },
    });
    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(true);
  });

  it("reads shared useModels store and refreshes live when mounted with no props", async () => {
    vi.mocked(listModels)
      .mockResolvedValueOnce({
        models: [{ id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true }],
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b.",
          pull_command: "ollama pull qwen3:8b",
        },
      } as Awaited<ReturnType<typeof listModels>>)
      .mockResolvedValueOnce({
        models: [{ id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true }],
        advisory: { kind: "none", message: "", pull_command: "" },
      } as Awaited<ReturnType<typeof listModels>>);

    const { loadModels } = useModels();
    await loadModels();

    const wrapper = mount(ModelDriftBanner);
    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(true);

    await wrapper.get('[data-testid="model-drift-refresh"]').trigger("click");
    await flushPromises();

    expect(listModels).toHaveBeenCalledTimes(2);
    expect(wrapper.emitted("refresh")).toHaveLength(1);
    expect(wrapper.find('[data-testid="model-drift-banner"]').exists()).toBe(false);
  });

  it("renders BreathMark instead of spinning refresh icon while loading", () => {
    const wrapper = mount(ModelDriftBanner, {
      props: {
        advisory: {
          kind: "outdated_or_small",
          message: "Pull qwen3:8b.",
          pull_command: "ollama pull qwen3:8b",
        },
        loading: true,
      },
    });

    const button = wrapper.get('[data-testid="model-drift-refresh"]');
    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    expect(button.find('[data-test="breath-mark"]').exists()).toBe(true);
    expect(button.text()).toContain("Refreshing...");
  });

  it("contains zero em dashes in component source", () => {
    const source = readFileSync("src/components/ModelDriftBanner.vue", "utf8");
    expect(source).not.toContain("\u2014");
  });
});
