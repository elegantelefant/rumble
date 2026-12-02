<script setup lang="ts">
import ElefantMark from "./ElefantMark.vue";

const props = withDefaults(
  defineProps<{
    variant?: "full" | "compact" | "mark";
  }>(),
  {
    variant: "full",
  },
);
</script>

<template>
  <div
    class="flex items-center gap-3"
    :class="props.variant === 'mark' ? 'justify-center' : 'justify-start'"
  >
    <div
      v-if="props.variant !== 'compact'"
      class="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--card)]"
      aria-label="Elefant logo"
    >
      <slot name="mark">
        <ElefantMark class="h-6 w-6 text-[var(--primary)]" />
      </slot>
    </div>
    <div v-if="props.variant !== 'mark'" class="leading-tight text-left">
      <div
        class="font-semibold tracking-tight text-[var(--primary-900)]"
        :class="props.variant === 'full' ? 'text-[1.65rem]' : 'text-lg'"
      >
        Elefant
      </div>
      <div
        class="uppercase tracking-[0.45em] text-[var(--primary-500)]"
        :class="props.variant === 'full' ? 'text-[0.68rem]' : 'text-[0.58rem]'"
      >
        Rumble
      </div>
    </div>
  </div>
</template>
