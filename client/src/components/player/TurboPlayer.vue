<template>
  <div class="turbo-player">
    <div class="turbo-stage">
      <iframe
        v-if="embedUrl"
        :src="embedUrl"
        class="turbo-media"
        title="動画プレーヤー"
        allow="accelerometer; autoplay; encrypted-media; picture-in-picture"
        allowfullscreen
        referrerpolicy="strict-origin-when-cross-origin"
      ></iframe>
      <template v-else>
        <video
          ref="videoRef"
          class="turbo-media"
          controls
          playsinline
          preload="metadata"
          :poster="videoThumbnail || undefined"
          @error="onMediaError('映像')"
          @playing="onPlaying"
          @waiting="onWaiting"
          @stalled="onStalled"
          @ended="onEnded"
          @timeupdate="syncAudio"
          @seeking="syncAudio(true)"
          @play="syncAudioPlay"
          @pause="syncAudioPause"
          @ratechange="syncAudioRate"
          @volumechange="syncAudioVolume"
        ></video>
        <audio ref="audioRef" preload="metadata" @error="onMediaError('音声')"></audio>
        <div v-if="mode?.prefer === 'audio' && currentUrl" class="audio-visual" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
          </svg>
          <span>音声のみ再生中</span>
        </div>
      </template>
      <div v-if="loading" class="turbo-overlay" role="status">
        <span class="turbo-spinner" aria-hidden="true"></span>
        <span>{{ loadingText }}</span>
      </div>
      <div v-else-if="fatalError" class="turbo-overlay turbo-overlay-error" role="alert">
        <strong>再生できませんでした</strong>
        <span>{{ fatalError }}</span>
        <span class="turbo-overlay-note">下の再生ログに、試したインスタンスごとの理由が残っています。</span>
        <div class="turbo-overlay-actions">
          <button type="button" @click="retryFromScratch">最初からはしごし直す</button>
          <button type="button" @click="switchToEmbed">埋め込みで再生</button>
        </div>
      </div>
    </div>

    <div class="turbo-bar">
      <span class="turbo-mode-badge">{{ modeLabel }}</span>
      <span v-if="source" class="turbo-source">
        取得元: {{ source.kind }} / {{ hostOf(source.instance) }}
      </span>
      <label v-if="qualityOptions.length > 1" class="turbo-quality">
        画質
        <select :value="selectedQualityKey" @change="onQualityChange($event.target.value)">
          <option v-for="opt in qualityOptions" :key="opt.key" :value="opt.key">{{ opt.label }}</option>
        </select>
      </label>
      <button v-if="source" type="button" class="turbo-next" @click="climbNext" :disabled="loading">
        次のインスタンスへはしご
      </button>
    </div>

    <p v-if="statusText" class="turbo-status" role="status" aria-live="polite">{{ statusText }}</p>
    <PlaybackLogPanel
      :entries="logEntries"
      :log-text="logText"
      default-open
      @clear="clearLog"
    />
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import PlaybackLogPanel from "./PlaybackLogPanel.vue";
import { getPlaybackMode, playbackModeLabel } from "@/config/playbackModes.js";
import { ladderDirect } from "@/services/clientLadder.js";
import {
  createPlaybackLog,
  describeMediaError,
  describeNetworkState,
  hostOf,
} from "@/services/playbackLog.js";

const props = defineProps({
  videoId: { type: String, required: true },
  videoTitle: { type: String, default: "" },
  videoThumbnail: { type: String, default: "" },
  modeId: { type: String, required: true },
});
const emit = defineEmits(["ended"]);

const log = createPlaybackLog();
const logEntries = ref([]);
const logText = ref("");
log.subscribe(() => {
  logEntries.value = [...log.entries];
  logText.value = log.toText();
});

const videoRef = ref(null);
const audioRef = ref(null);
const loading = ref(false);
const loadingText = ref("インスタンスをはしご中…");
const fatalError = ref("");
const statusText = ref("");
const embedUrl = ref("");
const source = ref(null);
const streamData = ref(null);
const currentUrl = ref("");
const selectedQualityKey = ref("");
const skipped = ref([]);
let hlsInstance = null;
let stallTimer = null;
let lastProgressAt = 0;
let lastProgressTime = -1;
let autoClimbCount = 0;
let requestSeq = 0;
const MAX_AUTO_CLIMB = 3;

const mode = computed(() => getPlaybackMode(props.modeId));
const modeLabel = computed(() => playbackModeLabel(props.modeId));

const qualityOptions = computed(() => {
  const s = streamData.value;
  if (!s || embedUrl.value) return [];
  const prefer = mode.value?.prefer;
  if (prefer === "audio") {
    return s.audio.map((a, i) => ({ key: `audio:${i}`, label: a.quality || `${Math.round((a.bitrate || 0) / 1000)}kbps`, entry: a }));
  }
  if (prefer === "hls") return [];
  const list = prefer === "max" ? s.video : [...s.muxed, ...s.video];
  const seen = new Set();
  const options = [];
  list.forEach((entry, i) => {
    const key = `${prefer === "max" ? "video" : "any"}:${entry.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push({
      key,
      label: `${entry.quality || (entry.height ? entry.height + "p" : "不明")}${s.muxed.includes(entry) ? "" : " (映像のみ)"}`,
      entry,
      index: i,
    });
  });
  return options;
});

function clearLog() {
  log.clear();
}

function destroyHls() {
  if (hlsInstance) {
    try { hlsInstance.destroy(); } catch {}
    hlsInstance = null;
  }
}

function stopStallWatchdog() {
  if (stallTimer) clearInterval(stallTimer);
  stallTimer = null;
}

function startStallWatchdog() {
  stopStallWatchdog();
  lastProgressAt = Date.now();
  lastProgressTime = -1;
  stallTimer = setInterval(() => {
    const video = videoRef.value;
    if (!video || video.paused || video.ended || embedUrl.value) return;
    if (video.currentTime !== lastProgressTime) {
      lastProgressTime = video.currentTime;
      lastProgressAt = Date.now();
      return;
    }
    if (Date.now() - lastProgressAt > 12000) {
      log.warn("停滞検知", "12秒間再生位置が進んでいません", describeNetworkState(video));
      lastProgressAt = Date.now();
      maybeAutoClimb("再生が停滞したため");
    }
  }, 3000);
}

async function readLadderStream(res, seq) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (seq !== requestSeq) {
      try { await reader.cancel(); } catch {}
      return null;
    }
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === "start") {
        statusText.value = `候補${event.totalCandidates}件をはしご中…`;
        log.info("はしご候補", `${event.totalCandidates}件のインスタンスが候補です`);
      } else if (event.type === "attempt-start") {
        statusText.value = `試行中 (${event.attempt}/${Math.min(event.totalCandidates, 15)}): ${event.kind} ${hostOf(event.instance)}`;
        loadingText.value = statusText.value;
        log.info(`${event.kind} ${hostOf(event.instance)}`, "問い合わせ中…");
      } else if (event.type === "attempt" && event.log) {
        log.ingestAttempts([event.log]);
      } else if (event.type === "result") {
        result = { ...event, _streamed: true };
      }
    }
  }
  if (!result) throw new Error("サーバーから結果が返りませんでした");
  return result;
}

async function fetchLadder() {
  const seq = ++requestSeq;
  loading.value = true;
  fatalError.value = "";
  loadingText.value = "公開インスタンスを自動取得してはしご中…";
  const kind = mode.value?.kind || "auto";
  const params = new URLSearchParams({ kind });
  if (skipped.value.length) params.set("skip", skipped.value.join(","));
  log.info("はしご開始", `${modeLabel.value} / 動画 ${props.videoId}`, skipped.value.length ? `除外: ${skipped.value.map(hostOf).join(", ")}` : "");
  let data;
  try {
    params.set("stream", "1");
    const res = await fetch(`/api/turbo/stream/${encodeURIComponent(props.videoId)}?${params}`);
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    data = await readLadderStream(res, seq);
    if (!data) return; // 途中で動画/モードが変わった
  } catch (error) {
    if (seq !== requestSeq) return;
    loading.value = false;
    log.error("サーバー通信", "はしごAPIに接続できませんでした", String(error?.message || error));
    const direct = await ladderDirect(props.videoId, { kind, skip: skipped.value, log });
    if (seq !== requestSeq) return;
    if (!direct.ok) {
      loading.value = false;
      return failOrFallback("サーバーの /api/turbo/stream に接続できず、ブラウザ直接はしごも失敗しました");
    }
    data = { ok: true, stream: direct.stream };
  }
  if (seq !== requestSeq) return;
  if (!data._streamed) log.ingestAttempts(data.log);
  if (!data.ok || !data.stream) {
    const rateLimited = (data.log || []).some((a) => a.status === 429);
    log.error("サーバーはしご失敗", data.reason || "全インスタンスで取得失敗",
      `${data.tried ?? 0}件試行 / 候補${data.totalCandidates ?? "?"}件${rateLimited ? " / 429あり: サーバーのIPが制限されている可能性" : ""}`);
    // サーバーIPが制限されている場合に備え、ブラウザから直接はしごする
    const direct = await ladderDirect(props.videoId, { kind, skip: skipped.value, log });
    if (seq !== requestSeq) return;
    if (direct.ok) {
      data = { ok: true, stream: direct.stream };
    } else {
      loading.value = false;
      return failOrFallback("サーバー経由もブラウザ直接も、全インスタンスで取得に失敗しました (理由は再生ログ参照)");
    }
  }
  statusText.value = `取得成功: ${data.stream.kind} / ${hostOf(data.stream.instance)}`;
  streamData.value = data.stream;
  source.value = { kind: data.stream.kind, instance: data.stream.instance };
  log.ok("取得成功", `${data.stream.kind} / ${hostOf(data.stream.instance)}`, `muxed ${data.stream.muxed.length}件 / 映像 ${data.stream.video.length}件 / 音声 ${data.stream.audio.length}件${data.stream.hls ? " / HLSあり" : ""}`);
  await applyStream();
  if (seq === requestSeq) loading.value = false;
}

function pickInitialEntry() {
  const s = streamData.value;
  const prefer = mode.value?.prefer;
  if (prefer === "audio") return s.audio[0] || null;
  if (prefer === "lite") {
    return [...s.muxed].sort((a, b) => Math.abs((a.height || 360) - 360) - Math.abs((b.height || 360) - 360))[0] || s.muxed[0] || s.video[s.video.length - 1] || null;
  }
  if (prefer === "max") return s.video[0] || s.muxed[0] || null;
  // 既定: 音声込みで一番高いもの。なければ映像のみ最高画質 (+音声同期)
  return s.muxed[0] || s.video[0] || s.audio[0] || null;
}

async function applyStream(entryOverride = null) {
  const s = streamData.value;
  if (!s) return;
  destroyHls();
  const prefer = mode.value?.prefer;
  await nextTick();
  const video = videoRef.value;
  const audio = audioRef.value;
  if (!video) return;

  if (prefer === "hls") {
    if (!s.hls) {
      log.warn("HLS", "このインスタンスはHLSを返しませんでした。通常ストリームで再生します");
    } else {
      return playHls(s.hls);
    }
  }

  const entry = entryOverride || pickInitialEntry();
  if (!entry) {
    return failOrFallback("取得できたストリームの中に再生可能な形式がありませんでした");
  }
  selectedQualityKey.value =
    qualityOptions.value.find((o) => o.entry.url === entry.url)?.key || "";
  currentUrl.value = entry.url;

  const isMuxed = s.muxed.includes(entry);
  const isAudioOnly = s.audio.includes(entry);
  const needsSeparateAudio = !isMuxed && !isAudioOnly && s.audio.length > 0;

  log.info("再生開始", `${entry.quality || ""} ${entry.mimeType || ""}`.trim(), needsSeparateAudio ? "映像と音声を別々に同期再生" : isAudioOnly ? "音声のみ" : "音声込みストリーム");

  video.src = entry.url;
  video.muted = needsSeparateAudio;
  if (audio) {
    if (needsSeparateAudio) {
      audio.src = s.audio[0].url;
    } else {
      audio.removeAttribute("src");
      audio.load();
    }
  }
  try {
    await video.play();
    if (needsSeparateAudio && audio) await audio.play().catch(() => {});
  } catch (error) {
    // 自動再生ブロックは失敗ではない。ユーザーの再生ボタン待ちにする。
    log.info("自動再生", "ブラウザに自動再生を止められました。再生ボタンを押してください", String(error?.name || error));
  }
  startStallWatchdog();
}

async function playHls(url) {
  const video = videoRef.value;
  currentUrl.value = url;
  log.info("HLS再生", hostOf(url));
  if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = url;
  } else {
    try {
      const { default: Hls } = await import("hls.js");
      if (!Hls.isSupported()) throw new Error("hls.js未対応ブラウザ");
      hlsInstance = new Hls();
      hlsInstance.on(Hls.Events.ERROR, (_event, data) => {
        log.error("HLSエラー", `${data.type} / ${data.details}`, data.fatal ? "致命的" : "回復可能");
        if (data.fatal) maybeAutoClimb("HLSの致命的エラーのため");
      });
      hlsInstance.loadSource(url);
      hlsInstance.attachMedia(video);
    } catch (error) {
      log.error("HLS", "HLS再生を開始できませんでした", String(error?.message || error));
      return maybeAutoClimb("HLS開始失敗のため");
    }
  }
  try { await video.play(); } catch {}
  startStallWatchdog();
}

function onQualityChange(key) {
  const option = qualityOptions.value.find((o) => o.key === key);
  if (!option) return;
  const video = videoRef.value;
  const resumeAt = video?.currentTime || 0;
  const wasPaused = video?.paused;
  log.info("画質変更", option.label);
  applyStream(option.entry).then(() => {
    if (videoRef.value && resumeAt > 0) {
      videoRef.value.currentTime = resumeAt;
      if (wasPaused) videoRef.value.pause();
    }
  });
}

function maybeAutoClimb(reason) {
  if (loading.value || embedUrl.value) return;
  if (autoClimbCount >= MAX_AUTO_CLIMB) {
    log.error("自動はしご停止", `${MAX_AUTO_CLIMB}回はしごしても再生できませんでした`);
    return failOrFallback(`${reason}、自動はしごを${MAX_AUTO_CLIMB}回試しましたが再生できませんでした`);
  }
  autoClimbCount += 1;
  log.warn("自動はしご", `${reason}、次のインスタンスへ移ります (${autoClimbCount}/${MAX_AUTO_CLIMB})`);
  climbNext();
}

function climbNext() {
  statusText.value = "次のインスタンスへはしご中…";
  if (source.value?.instance && !skipped.value.includes(source.value.instance)) {
    skipped.value = [...skipped.value, source.value.instance];
  }
  source.value = null;
  streamData.value = null;
  fetchLadder();
}

function retryFromScratch() {
  skipped.value = [];
  autoClimbCount = 0;
  embedUrl.value = "";
  fatalError.value = "";
  start();
}

function switchToEmbed() {
  log.info("埋め込み", "youtube-nocookie埋め込みに切り替えます");
  embedUrl.value = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(props.videoId)}?autoplay=1&rel=0`;
  fatalError.value = "";
  loading.value = false;
  stopStallWatchdog();
}

function failOrFallback(message) {
  statusText.value = `失敗: ${message}`;
  if (mode.value?.fallbackEmbed) {
    log.warn("フォールバック", "はしご全滅のため埋め込みに切り替えます", message);
    switchToEmbed();
    return;
  }
  fatalError.value = message;
}

function onMediaError(which) {
  const media = which === "音声" ? audioRef.value : videoRef.value;
  if (!media?.error || embedUrl.value) return;
  log.error(`${which}エラー`, describeMediaError(media), describeNetworkState(media));
  if (which === "映像") maybeAutoClimb("映像ストリームのエラーのため");
}

function onPlaying() {
  log.ok("再生中", `${hostOf(currentUrl.value)} から再生できています`);
  autoClimbCount = 0;
}
function onWaiting() {
  log.info("バッファリング", "データ待ちです", describeNetworkState(videoRef.value));
}
function onStalled() {
  log.warn("停滞", "ブラウザがデータ取得の停滞を検知しました", describeNetworkState(videoRef.value));
}
function onEnded() {
  emit("ended");
}

// 映像+音声の同期 (maxモードなど)
function syncAudio(force = false) {
  const video = videoRef.value;
  const audio = audioRef.value;
  if (!video || !audio || !audio.src) return;
  if (force || Math.abs(audio.currentTime - video.currentTime) > 0.35) {
    audio.currentTime = video.currentTime;
  }
}
function syncAudioPlay() {
  const audio = audioRef.value;
  if (audio?.src) audio.play().catch(() => {});
}
function syncAudioPause() {
  audioRef.value?.pause();
}
function syncAudioRate() {
  if (audioRef.value && videoRef.value) audioRef.value.playbackRate = videoRef.value.playbackRate;
}
function syncAudioVolume() {
  const video = videoRef.value;
  const audio = audioRef.value;
  if (video && audio?.src) {
    audio.volume = video.volume;
    audio.muted = video.muted && !!audio.src ? false : video.muted;
  }
}

function start() {
  destroyHls();
  stopStallWatchdog();
  embedUrl.value = "";
  fatalError.value = "";
  source.value = null;
  streamData.value = null;
  currentUrl.value = "";
  if (mode.value?.kind === "embed-nocookie") {
    log.info("nocookie埋め込み", "youtube-nocookie.com で再生します");
    embedUrl.value = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(props.videoId)}?autoplay=1&rel=0`;
    return;
  }
  fetchLadder();
}

onMounted(start);
watch(() => [props.videoId, props.modeId], () => {
  skipped.value = [];
  autoClimbCount = 0;
  log.info("モード/動画変更", `${modeLabel.value} / ${props.videoId}`);
  start();
});
onBeforeUnmount(() => {
  requestSeq += 1;
  destroyHls();
  stopStallWatchdog();
});
</script>

<style scoped>
.turbo-player { width: 100%; }
.turbo-stage {
  position: relative;
  aspect-ratio: 16 / 9;
  background: #000;
  border-radius: 12px;
  overflow: hidden;
}
.turbo-media { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
.audio-visual {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: #fff;
  background: radial-gradient(120% 120% at 50% 0%, #2b3a55 0%, #0b0f16 70%);
  pointer-events: none;
}
.turbo-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  text-align: center;
  color: #fff;
  background: rgb(0 0 0 / 55%);
  backdrop-filter: blur(2px);
}
.turbo-overlay-error strong { font-size: 1.05rem; }
.turbo-overlay-note { color: rgb(255 255 255 / 75%); font-size: 0.85rem; }
.turbo-overlay-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 6px; }
.turbo-overlay-actions button {
  padding: 8px 16px;
  border: 1px solid rgb(255 255 255 / 40%);
  border-radius: 999px;
  background: rgb(255 255 255 / 12%);
  color: #fff;
  font: inherit;
  font-size: 0.88rem;
  cursor: pointer;
}
.turbo-overlay-actions button:hover { background: rgb(255 255 255 / 24%); }
.turbo-spinner {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 3px solid rgb(255 255 255 / 25%);
  border-top-color: #fff;
  animation: turbo-spin 0.8s linear infinite;
}
@keyframes turbo-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .turbo-spinner { animation-duration: 2s; }
}
.turbo-status {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 0.86rem;
  font-weight: 600;
  word-break: break-all;
}
.turbo-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: 10px;
  font-size: 0.85rem;
  color: var(--text-secondary);
}
.turbo-mode-badge {
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--accent-color);
  color: var(--on-accent);
  font-weight: 700;
  font-size: 0.78rem;
}
.turbo-source { word-break: break-all; }
.turbo-quality { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; }
.turbo-quality select {
  padding: 5px 8px;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
}
.turbo-next {
  padding: 6px 14px;
  border: 1px solid var(--border-color);
  border-radius: 999px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font: inherit;
  font-size: 0.83rem;
  cursor: pointer;
}
.turbo-next:hover:not(:disabled) { background: var(--hover-bg); }
.turbo-next:disabled { opacity: 0.5; cursor: default; }
</style>
