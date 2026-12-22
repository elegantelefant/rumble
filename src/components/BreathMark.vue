<script setup lang="ts">
// ABOUTME: Quiet wabi-sabi breathing indicator replacing spinning and pulsing loaders.
// ABOUTME: Driven by breath CSS tokens, time-of-day cadence, and reduced-motion stillness.

import { computed } from "vue";
import { breathCadenceCss } from "../utils/breathCadence";

const props = withDefaults(
  defineProps<{
    size?: "sm" | "md";
    now?: Date;
  }>(),
  {
    size: "sm",
    now: undefined,
  },
);

const breathStyle = computed(() => ({
  "--duration-breath": breathCadenceCss(props.now),
}));
</script>

<template>
  <span
    data-test="breath-mark"
    aria-hidden="true"
    class="animate-breath inline-block shrink-0 rounded-full bg-current"
    :class="props.size === 'md' ? 'h-4 w-4 text-[var(--accent)]' : 'h-2.5 w-2.5'"
    :style="breathStyle"
  />
</template>
