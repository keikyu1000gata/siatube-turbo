<template>
  <div class="log-panel">
    <button type="button" class="log-toggle" :aria-expanded="open" @click="open = !open">
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <path d="M4 6h16M4 12h16M4 18h10" />
      </svg>
      <span>再生ログ</span>
      <span v-if="errorCount" class="log-badge log-badge-error">失敗 {{ errorCount }}</span>
      <span v-else-if="entries.length" class="log-badge">{{ entries.length }}件</span>
      <svg class="log-chevron" :class="{ open }" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
    <div v-if="open" class="log-body">
      <div class="log-actions">
        <button type="button" @click="copyLog">{{ copied ? "コピーしました" : "ログをコピー" }}</button>
        <button type="button" @click="$emit('clear')">クリア</button>
      </div>
      <ol v-if="entries.length" class="log-list">
        <li v-for="(entry, i) in entries" :key="i" :class="`level-${entry.level}`">
          <span class="log-time">{{ timeOf(entry) }}</span>
          <span v-if="entry.source" class="log-source">{{ entry.source }}</span>
          <span class="log-message">{{ entry.message }}</span>
          <span v-if="entry.detail" class="log-detail">{{ entry.detail }}</span>
        </li>
      </ol>
      <p v-else class="log-empty">まだログはありません。再生を試すと 試したインスタンスと失敗理由がここに残ります。</p>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from "vue";

const props = defineProps({
  entries: { type: Array, default: () => [] },
  logText: { type: String, default: "" },
  defaultOpen: { type: Boolean, default: false },
});
defineEmits(["clear"]);

const open = ref(props.defaultOpen);
const copied = ref(false);
const errorCount = computed(() => props.entries.filter((e) => e.level === "error" || e.level === "warn").length);

function timeOf(entry) {
  try {
    return entry.at.toLocaleTimeString("ja-JP", { hour12: false });
  } catch {
    return "";
  }
}

async function copyLog() {
  try {
    await navigator.clipboard.writeText(props.logText);
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  } catch {}
}
</script>

<style scoped>
.log-panel {
  margin-top: 10px;
  border: 1px solid var(--border-color);
  border-radius: 12px;
  background: var(--bg-secondary);
  overflow: hidden;
}
.log-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 10px 14px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
}
.log-toggle:hover { background: var(--hover-bg); }
.log-chevron { margin-left: auto; transition: transform 0.2s ease; }
.log-chevron.open { transform: rotate(180deg); }
.log-badge {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--hover-bg);
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 600;
}
.log-badge-error { background: color-mix(in srgb, var(--danger) 14%, transparent); color: var(--danger); }
.log-body { border-top: 1px solid var(--border-color); padding: 10px 14px 14px; }
.log-actions { display: flex; gap: 8px; margin-bottom: 10px; }
.log-actions button {
  padding: 5px 12px;
  border: 1px solid var(--border-color);
  border-radius: 999px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
}
.log-actions button:hover { background: var(--hover-bg); }
.log-list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 320px;
  overflow-y: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.78rem;
  line-height: 1.7;
}
.log-list li { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 2px 0; border-bottom: 1px dashed var(--border-color); }
.log-list li:last-child { border-bottom: 0; }
.log-time { color: var(--text-secondary); flex-shrink: 0; }
.log-source { font-weight: 700; word-break: break-all; }
.log-message { word-break: break-word; }
.log-detail { color: var(--text-secondary); word-break: break-all; }
.level-ok .log-message { color: var(--success); }
.level-warn .log-message { color: #b45309; }
html.dark-mode .level-warn .log-message { color: #fbbf24; }
.level-error .log-message { color: var(--danger); font-weight: 600; }
.log-empty { margin: 0; color: var(--text-secondary); font-size: 0.85rem; }
</style>
