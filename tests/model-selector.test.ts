// ABOUTME: Unit tests for ModelSelector.vue covering dropdown selection, auto-selection, and live refresh.
// ABOUTME: Verifies controlled prop mode, shared useModels integration, and focus auto-refresh option.

import { mount, flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ModelSelector from "../src/components/ModelSelector.vue";
import { listModels } from "../src/api/sidecar";
import { backendMode } from "../src/composables/backendMode";
import { invalidateModels } from "../src/composables/models";

vi.mock("../src/api/sidecar", () => ({
  listModels: vi.fn(),
}));

describe("ModelSelector", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    backendMode.value = "ollama";
    invalidateModels();
  });

  it("renders provided available models and emits update:modelValue on selection", async () => {
    const wrapper = mount(ModelSelector, {
      props: {
        modelValue: "qwen3:8b",
        models: [
          { id: "qwen3:8b", label: "qwen3:8b", provider: "ollama", available: true },
          { id: "gemma3:12b", label: "gemma3:12b", provider: "ollama", available: true },
          { id: "offline:1b", label: "offline:1b", provider: "ollama", available: false },
        ],
      },
    });

    const options = wrapper.findAll("option");
    expect(options.map((o) => o.text())).toEqual(["qwen3:8b", "gemma3:12b"]);

    const select = wrapper.get('[data-testid="model-selector-select"]');
    await select.setValue("gemma3:12b");

    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["gemma3:12b"]);
  });

  it("auto-selects the first available model when modelValue is empty or no longer installed", async () => {
    const wrapper = mount(ModelSelector, {
      props: {
        modelValue: "",
        models: [
          { id: "qwen3:8b", label: "qwen3:8b", provider: "ollama", available: true },
          { id: "gemma3:12b", label: "gemma3:12b", provider: "ollama", available: true },
        ],
      },
    });

    expect(wrapper.emitted("update:modelValue")).toEqual([["qwen3:8b"]]);

    await wrapper.setProps({
      modelValue: "removed-model",
      models: [{ id: "gemma3:12b", label: "gemma3:12b", provider: "ollama", available: true }],
    });

    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["gemma3:12b"]);
  });

  it("disables select and shows placeholder when no models are available", () => {
    const wrapper = mount(ModelSelector, {
      props: {
        modelValue: "",
        models: [],
        placeholder: "Pull a model first",
      },
    });

    const select = wrapper.get('[data-testid="model-selector-select"]');
    expect((select.element as HTMLSelectElement).disabled).toBe(true);
    expect(select.text()).toContain("Pull a model first");
  });

  it("loads from shared useModels on mount and refreshes live on button click", async () => {
    vi.mocked(listModels)
      .mockResolvedValueOnce({
        models: [{ id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: true }],
      })
      .mockResolvedValueOnce({
        models: [
          { id: "llama3.2:latest", provider: "ollama", name: "llama3.2:latest", default: false },
          { id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true },
        ],
      });

    const wrapper = mount(ModelSelector, {
      props: { modelValue: "" },
    });
    await flushPromises();

    expect(listModels).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll("option").map((o) => o.text())).toEqual(["llama3.2:latest"]);
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["llama3.2:latest"]);

    await wrapper.get('[data-testid="model-selector-refresh"]').trigger("click");
    await flushPromises();

    expect(listModels).toHaveBeenCalledTimes(2);
    expect(wrapper.emitted("refresh")).toHaveLength(1);
    expect(wrapper.findAll("option").map((o) => o.text())).toEqual(["llama3.2:latest", "qwen3:8b"]);
  });

  it("refreshes models on window focus when refreshOnFocus is enabled and cleans up on unmount", async () => {
    vi.mocked(listModels).mockResolvedValue({
      models: [{ id: "qwen3:8b", provider: "ollama", name: "qwen3:8b", default: true }],
    });

    const wrapper = mount(ModelSelector, {
      props: {
        modelValue: "",
        autoLoad: false,
        refreshOnFocus: true,
      },
    });

    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(listModels).toHaveBeenCalledTimes(1);

    wrapper.unmount();
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("disables refresh button and renders BreathMark while loading", () => {
    const wrapper = mount(ModelSelector, {
      props: {
        modelValue: "qwen3:8b",
        models: [{ id: "qwen3:8b", label: "qwen3:8b", provider: "ollama", available: true }],
        loading: true,
      },
    });

    const button = wrapper.get('[data-testid="model-selector-refresh"]');
    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    expect(button.find('[data-test="breath-mark"]').exists()).toBe(true);
    expect(button.find("svg").exists()).toBe(false);
  });
});
