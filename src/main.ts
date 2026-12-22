import "./style.css";

import { createApp } from "vue";
import App from "./App.vue";
import { VueQueryPlugin, vueQueryPluginOptions } from "./plugins/query";
import router from "./router";

export const DARK_MODE_MEDIA_QUERY = "(prefers-color-scheme: dark)";

/**
 * Syncs the `.dark` class on the root element with the OS colour scheme on boot
 * and on live preference changes. Guards cleanly when `matchMedia` is absent
 * (e.g., jsdom / minimal test environments).
 */
export function syncSystemTheme(
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
  win: Partial<Pick<Window, "matchMedia">> | undefined = typeof window !== "undefined" ? window : undefined,
): () => void {
  if (!root || !win || typeof win.matchMedia !== "function") {
    return () => {};
  }

  const media = win.matchMedia(DARK_MODE_MEDIA_QUERY);
  if (!media) {
    return () => {};
  }

  const apply = (isDark: boolean) => {
    root.classList.toggle("dark", isDark);
  };

  apply(Boolean(media.matches));

  const onChange = (event: MediaQueryListEvent) => {
    apply(Boolean(event.matches));
  };

  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }

  if (typeof media.addListener === "function") {
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }

  return () => {};
}

syncSystemTheme();

if (typeof document !== "undefined" && document.getElementById("app")) {
  createApp(App).use(router).use(VueQueryPlugin, vueQueryPluginOptions).mount("#app");
}
