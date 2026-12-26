<template>
  <div class="mode-dropdown">
    <button
      type="button"
      class="mode-button"
      :aria-expanded="isOpen"
      aria-haspopup="listbox"
      @click="$emit('toggle')"
    >
      <span class="mode-button-label">{{ labelText }}</span>
      <svg class="mode-chevron" :class="{ open: isOpen }" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    <div v-if="isOpen" class="mode-menu" role="listbox" aria-label="再生モード">
      <button
        v-for="mode in PLAYBACK_MODES"
        :key="mode.id"
        type="button"
        class="mode-item"
        :class="{ active: mode.id === resolvedStreamType }"
        role="option"
        :aria-selected="mode.id === resolvedStreamType"
        @click.stop="$emit('select', mode.id)"
      >
        <span class="mode-item-head">
          <span class="mode-item-label">{{ mode.label }}</span>
          <span v-if="mode.experimental" class="mode-badge">実験</span>
          <svg v-if="mode.id === resolvedStreamType" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
        </span>
        <span class="mode-item-desc">{{ mode.description }}</span>
      </button>
    </div>
  </div>
</template>

<script setup>
import { computed } from "vue";
import { PLAYBACK_MODES, playbackModeLabel } from "@/config/playbackModes.js";

const props = defineProps({
  resolvedStreamType: { type: String, default: "" },
  isOpen: { type: Boolean, default: false },
});
defineEmits(["toggle", "select"]);

const labelText = computed(() =>
  props.resolvedStreamType
    ? `再生モード: ${playbackModeLabel(props.resolvedStreamType)}`
    : "再生モードを選ぶ",
);
</script>

<style scoped>
.mode-dropdown { position: relative; width: max-content; max-width: 100%; }
.mode-button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 8px 14px;
  border: 1px solid var(--border-color);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font: inherit;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.2s ease;
}
.mode-button:hover { background: var(--hover-bg); }
.mode-button-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mode-chevron { flex-shrink: 0; transition: transform 0.2s ease; }
.mode-chevron.open { transform: rotate(180deg); }
.mode-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 1000;
  width: min(380px, calc(100vw - 32px));
  max-height: min(70vh, 560px);
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--border-color);
  border-radius: 14px;
  background: var(--bg-primary);
  box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
}
.mode-item {
  display: block;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.mode-item:hover { background: var(--hover-bg); }
.mode-item.active { background: color-mix(in srgb, var(--accent-color) 10%, transparent); }
.mode-item-head { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 0.92rem; }
.mode-item-head svg { margin-left: auto; color: var(--accent-color); flex-shrink: 0; }
.mode-badge {
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, #d97706 16%, transparent);
  color: #b45309;
  font-size: 0.7rem;
  font-weight: 700;
}
html.dark-mode .mode-badge { color: #fbbf24; }
.mode-item-desc {
  display: block;
  margin-top: 2px;
  color: var(--text-secondary);
  font-size: 0.8rem;
  line-height: 1.5;
}
</style>
