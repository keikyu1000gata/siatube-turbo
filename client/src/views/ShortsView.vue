<template>
  <div class="shorts-page">
    <div v-if="loading && !items.length" class="shorts-state" role="status">
      <span class="shorts-spinner" aria-hidden="true"></span>
      <p>ショートを読み込み中…</p>
      <p class="shorts-state-note">ショート一覧を取得しています（再生方式: {{ modeLabel }}）</p>
    </div>
    <div v-else-if="error && !items.length" class="shorts-state" role="alert">
      <p class="shorts-error-title">ショート一覧を取得できませんでした</p>
      <p class="shorts-state-note">{{ error }}</p>
      <button type="button" class="shorts-retry" @click="loadFeed(true)">もう一度はしごする</button>
      <PlaybackLogPanel :entries="logEntries" :log-text="logText" default-open @clear="clearLog" />
    </div>

    <div
      v-else
      ref="scrollerRef"
      class="shorts-scroller"
      tabindex="0"
      aria-label="ショート動画。上下スワイプ、または矢印キーで切り替え"
      @keydown="onKeydown"
    >
      <section
        v-for="(item, index) in items"
        :key="item.videoId"
        class="short-slide"
        :data-index="index"
        :aria-label="item.title"
      >
        <div class="short-frame">
          <video
            v-if="players[index]?.url"
            :ref="(el) => setVideoRef(index, el)"
            class="short-video"
            :src="players[index].url"
            :poster="item.thumbnail"
            loop
            playsinline
            :muted="muted"
            preload="metadata"
            @click="togglePlay(index)"
            @error="onVideoError(index)"
            @playing="onPlaying(index)"
          ></video>
          <iframe
            v-else-if="players[index]?.embed && (index === activeIndex || index === activeIndex + 1)"
            class="short-video"
            :class="{ 'short-embed-preload': index !== activeIndex }"
            :ref="(el) => setEmbedRef(index, el)"
            @load="onEmbedLoad(index)"
            :src="embedSrc(item)"
            title="ショート動画"
            allow="accelerometer; autoplay; encrypted-media; picture-in-picture"
            allowfullscreen
            referrerpolicy="strict-origin-when-cross-origin"
          ></iframe>
          <img v-else class="short-video short-poster" :src="item.thumbnail" :alt="item.title" />
          <div v-if="players[index]?.loading" class="short-loading" role="status">
            <span class="shorts-spinner" aria-hidden="true"></span>
          </div>
          <button
            v-if="players[index]?.url && pausedIndex === index"
            type="button"
            class="short-play-indicator"
            aria-label="再生"
            @click="togglePlay(index)"
          >
            <svg viewBox="0 0 24 24" width="44" height="44" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>
          </button>

          <div class="short-meta">
            <p class="short-author">{{ item.author }}</p>
            <p class="short-title">{{ item.title }}</p>
            <p v-if="players[index]?.note" class="short-note">{{ players[index].note }}</p>
          </div>

          <div class="short-actions">
            <button type="button" :aria-label="muted ? '音声をオン' : 'ミュート'" @click="toggleMute">
              <svg v-if="muted" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none" /><path d="m16 9 5 6M21 9l-5 6" /></svg>
              <svg v-else viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.4 9.4 0 0 1 0 13" /></svg>
              <span>{{ muted ? "音声オフ" : "音声オン" }}</span>
            </button>
            <router-link :to="`/watch?v=${item.videoId}`" aria-label="通常画面で開く">
              <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7" /></svg>
              <span>開く</span>
            </router-link>
            <button type="button" aria-label="次のショート" @click="goTo(index + 1)">
              <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6" /></svg>
              <span>次へ</span>
            </button>
          </div>
        </div>
      </section>
      <div class="short-slide short-end">
        <p>ここまでです</p>
        <button type="button" class="shorts-retry" @click="loadMore">別のショートをはしご取得</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import PlaybackLogPanel from "@/components/player/PlaybackLogPanel.vue";
import { createPlaybackLog, describeMediaError, hostOf } from "@/services/playbackLog.js";
import { search as searchSiaTube } from "@/services/api/siatubeApi.js";
import { normalizeSearchItems } from "@/services/api/siatubeAdapters.js";
import { ladderDirect } from "@/services/clientLadder.js";
import { loadDefaultPlayback } from "@/services/storage/settingsManager.js";
import { playbackModeLabel } from "@/config/playbackModes.js";

const log = createPlaybackLog();
const logEntries = ref([]);
const logText = ref("");
log.subscribe(() => {
  logEntries.value = [...log.entries];
  logText.value = log.toText();
});
function clearLog() { log.clear(); }

const items = ref([]);
const players = reactive({}); // index -> { url, embed, loading, note, skipped: [] }
const loading = ref(false);
const error = ref("");
const muted = ref(true);
const activeIndex = ref(0);
const pausedIndex = ref(-1);
const scrollerRef = ref(null);
const videoRefs = new Map();
let observer = null;
const queries = ["#shorts 日本語", "ショート動画 人気", "#shorts 日本", "面白い ショート動画", "#shorts バズった", "日本のショート動画"];
let queryCursor = 0;

const embedRefs = new Map();
function setEmbedRef(index, el) {
  if (el) embedRefs.set(index, el);
  else embedRefs.delete(index);
}
function embedCommand(index, func) {
  const frame = embedRefs.get(index);
  frame?.contentWindow?.postMessage(JSON.stringify({ event: "command", func, args: [] }), "*");
}
function onEmbedLoad(index) {
  // 事前読み込み分は再生を止めて待機させ、スワイプ時に即再生する
  if (index !== activeIndex.value) {
    setTimeout(() => embedCommand(index, "pauseVideo"), 300);
  }
}

function setVideoRef(index, el) {
  if (el) videoRefs.set(index, el);
  else videoRefs.delete(index);
}

// 設定の再生モードをショートにも効かせる
function playbackMode() {
  // 設定はJSON文字列で保存されているため、専用ローダーで読む
  try { return loadDefaultPlayback() || "turbo-auto"; } catch { return "turbo-auto"; }
}
const modeLabel = playbackModeLabel(playbackMode());
// 日本語タイトル/チャンネルを優先する簡易アルゴリズム
function rankJapanese(list) {
  const jp = /[\u3040-\u30ff\u4e00-\u9fff]/;
  return list
    .map((item, i) => ({ item, score: (jp.test(item.title || "") ? 2 : 0) + (jp.test(item.author || "") ? 1 : 0), i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ item }) => item);
}

function embedSrc(item) {
  const host = playbackMode() === "1" ? "www.youtube.com" : "www.youtube-nocookie.com";
  const params = new URLSearchParams({
    autoplay: "1",
    mute: muted.value ? "1" : "0",
    loop: "1",
    playlist: item.videoId,
    rel: "0",
    playsinline: "1",
    controls: "0",
    modestbranding: "1",
    iv_load_policy: "3",
    fs: "0",
    disablekb: "1",
    enablejsapi: "1",
  });
  return `https://${host}/embed/${encodeURIComponent(item.videoId)}?${params}`;
}

async function loadFeed(reset = false) {
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  const q = queries[queryCursor % queries.length];
  queryCursor += 1;
  log.info("ショート取得", `検索語「${q}」でインスタンスをはしご`);
  try {
    const res = await fetch(`/api/turbo/shorts?q=${encodeURIComponent(q)}`);
    const data = await res.json();
    log.ingestAttempts(data.log);
    if (!data.ok || !data.items?.length) {
      throw new Error(data.reason || "ショートが見つかりませんでした");
    }
    const known = new Set(items.value.map((i) => i.videoId));
    const fresh = rankJapanese(data.items.filter((i) => !known.has(i.videoId)));
    items.value = reset ? data.items : [...items.value, ...fresh];
    log.ok("ショート取得", `${data.source.kind} / ${hostOf(data.source.instance)} から${fresh.length}件追加`);
    if (fresh.length < 8) {
      // インスタンス検索はショートが少なくなりがちなので、自前検索のショート枠で補完する
      const supplement = await fetchOwnShorts(q);
      const knownNow = new Set(items.value.map((i) => i.videoId));
      const extra = supplement.filter((i) => !knownNow.has(i.videoId));
      if (extra.length) {
        items.value = [...items.value, ...extra];
        log.ok("ショート補完", `自前検索から${extra.length}件追加`);
      }
    }
  } catch (e) {
    // フォールバック: 自前検索API
    log.warn("ショート取得", "インスタンスはしご失敗。自前検索にフォールバックします", String(e?.message || e));
    try {
      const list = await fetchOwnShorts(q);
      if (!list.length) throw new Error("自前検索でもショートが見つかりませんでした");
      items.value = reset ? list : [...items.value, ...list];
      log.ok("ショート取得", `自前検索から${list.length}件`);
    } catch (fallbackError) {
      error.value = String(fallbackError?.message || e?.message || fallbackError);
      log.error("ショート取得", "取得できませんでした", error.value);
    }
  } finally {
    loading.value = false;
    await nextTick();
    setupObserver();
    if (items.value.length) activate(activeIndex.value);
  }
}

async function fetchOwnShorts(q) {
  const data = await searchSiaTube(q);
  // 生データの type: "shorts" を使う (正規化後は video に潰れてしまうため)
  const raw = Array.isArray(data?.items) ? data.items : [];
  const shorts = raw.filter((v) => v?.videoId && (v.type === "shorts" || v.type === "short"));
  const pool = shorts.length ? shorts : normalizeSearchItems(raw).map((v) => ({ ...v, videoId: v.id, channelName: v.channel }));
  return pool.map((v) => ({
    videoId: v.videoId,
    title: v.title || "",
    author: v.channelName || "",
    thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
    duration: null,
  }));
}

function loadMore() {
  loadFeed(false);
}

async function ensurePlayer(index) {
  const item = items.value[index];
  if (!item) return;
  if (!players[index]) players[index] = { url: "", embed: false, loading: false, note: "", skipped: [] };
  const player = players[index];
  if (player.url || player.embed || player.loading) return;
  const mode = playbackMode();
  if (mode === "1" || mode === "nocookie") {
    // 埋め込み設定なら、はしごせず最初から埋め込みで再生する
    player.embed = true;
    player.note = mode === "1" ? "埋め込み再生中（設定: 通常）" : "埋め込み再生中（設定: nocookie）";
    log.info("ショート再生", `${item.videoId} は${player.note}`);
    return;
  }
  player.loading = true;
  player.note = "インスタンスをはしご中…";
  try {
    const kind = mode === "piped" || mode === "invidious" ? mode : "auto";
    const params = new URLSearchParams({ kind });
    if (player.skipped.length) params.set("skip", player.skipped.join(","));
    const res = await fetch(`/api/turbo/stream/${encodeURIComponent(item.videoId)}?${params}`);
    const data = await res.json();
    log.ingestAttempts(data.log);
    let stream = data.stream;
    const pickEntry = (s) => {
      if (!s) return null;
      if (mode === "audio") return s.audio?.[0] || s.muxed?.[s.muxed.length - 1] || null;
      if (mode === "lite") return s.muxed?.[s.muxed.length - 1] || s.video?.[s.video.length - 1] || null;
      if (mode === "max") return s.video?.[0] || s.muxed?.[0] || null;
      return s.muxed?.[0] || s.video?.[s.video.length - 1] || null;
    };
    let entry = pickEntry(stream);
    if (!data.ok || !entry) {
      // サーバーIPが429等で制限されている場合はブラウザ直接はしご
      const direct = await ladderDirect(item.videoId, { kind, skip: player.skipped, log, maxAttempts: 8 });
      if (direct.ok) {
        stream = direct.stream;
        entry = pickEntry(stream);
      }
    }
    if (!entry) {
      throw new Error(data.reason || "再生可能なストリームがありませんでした");
    }
    player.url = entry.url;
    player.instance = stream.instance;
    player.note = `${stream.kind} / ${hostOf(stream.instance)}`;
    log.ok("ショート再生準備", `${item.videoId} を ${player.note} から取得`);
  } catch (e) {
    player.embed = true;
    player.note = "はしご失敗のため埋め込み再生";
    log.warn("ショート再生", `${item.videoId} は埋め込みにフォールバック`, String(e?.message || e));
  } finally {
    player.loading = false;
    await nextTick();
    if (index === activeIndex.value) playIndex(index);
  }
}

function playIndex(index) {
  const video = videoRefs.get(index);
  if (!video) return;
  video.muted = muted.value;
  video.play().then(() => {
    if (pausedIndex.value === index) pausedIndex.value = -1;
  }).catch((e) => {
    // 音声オンの自動再生が止められたらミュートで再試行 (本家と同じ挙動)
    if (!muted.value) {
      muted.value = true;
      video.muted = true;
      video.play().catch(() => {});
      log.info("ショート再生", "自動再生制限のためミュートで再生します", String(e?.name || e));
    }
  });
}

function pauseOthers(except) {
  for (const [index, video] of videoRefs) {
    if (index !== except && !video.paused) video.pause();
  }
}

function activate(index) {
  if (index < 0 || index >= items.value.length) return;
  activeIndex.value = index;
  pauseOthers(index);
  ensurePlayer(index);
  // 次も先読みしておくとスワイプが滑らか (埋め込みでも次1枚だけ事前読み込み)
  if (index + 1 < items.value.length) ensurePlayer(index + 1);
  embedCommand(index, "playVideo");
  embedCommand(index - 1, "pauseVideo");
  playIndex(index);
  // 残り少なくなったら追加取得
  if (index >= items.value.length - 3) loadFeed(false);
}

function goTo(index) {
  const scroller = scrollerRef.value;
  if (!scroller) return;
  const slide = scroller.querySelector(`[data-index="${index}"]`);
  slide?.scrollIntoView({ behavior: "smooth" });
}

function onKeydown(event) {
  if (event.key === "ArrowDown" || event.key === "j") {
    event.preventDefault();
    goTo(activeIndex.value + 1);
  } else if (event.key === "ArrowUp" || event.key === "k") {
    event.preventDefault();
    goTo(activeIndex.value - 1);
  } else if (event.key === " ") {
    event.preventDefault();
    togglePlay(activeIndex.value);
  }
}

function togglePlay(index) {
  const video = videoRefs.get(index);
  if (!video) return;
  if (video.paused) {
    video.play().catch(() => {});
    pausedIndex.value = -1;
  } else {
    video.pause();
    pausedIndex.value = index;
  }
}

function toggleMute() {
  muted.value = !muted.value;
  for (const video of videoRefs.values()) video.muted = muted.value;
}

function onPlaying(index) {
  if (pausedIndex.value === index) pausedIndex.value = -1;
}

function onVideoError(index) {
  const video = videoRefs.get(index);
  const player = players[index];
  const item = items.value[index];
  log.error("ショート再生エラー", `${item?.videoId}: ${describeMediaError(video)}`);
  if (player && player.instance && player.skipped.length < 2) {
    // 次のインスタンスへはしごし直す
    player.skipped = [...player.skipped, player.instance];
    player.url = "";
    player.instance = null;
    log.warn("ショートはしご", "次のインスタンスで取り直します");
    ensurePlayer(index);
  } else if (player) {
    player.url = "";
    player.embed = true;
    player.note = "再生エラーのため埋め込み再生";
  }
}

function setupObserver() {
  observer?.disconnect();
  const scroller = scrollerRef.value;
  if (!scroller) return;
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
          const index = Number(entry.target.dataset.index);
          if (!Number.isNaN(index) && index !== activeIndex.value) activate(index);
          else if (!Number.isNaN(index)) playIndex(index);
        }
      }
    },
    { root: scroller, threshold: [0.6] },
  );
  scroller.querySelectorAll(".short-slide[data-index]").forEach((el) => observer.observe(el));
}

onMounted(() => {
  // 埋め込み先へ先に接続しておくと最初の再生が速い
  for (const host of ["https://www.youtube-nocookie.com", "https://www.youtube.com", "https://i.ytimg.com"]) {
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = host;
    document.head.appendChild(link);
  }
  document.body.classList.add("shorts-fullscreen");
  document.title = "ショート - しあtube Turbo";
  loadFeed(true);
});
onBeforeUnmount(() => {
  document.body.classList.remove("shorts-fullscreen");
  observer?.disconnect();
  pauseOthers(-1);
});
</script>

<style scoped>
/* 本家のように全画面。下のメニューバーだけ残す */
:global(body.shorts-fullscreen #app) { padding-top: 0 !important; }
:global(body.shorts-fullscreen .header-wrapper) { display: none !important; }
:global(body.shorts-fullscreen .app-content) { margin-left: 0 !important; }
@media (min-width: 790px) {
  :global(body.shorts-fullscreen .sidebar) { display: none !important; }
}
.shorts-page {
  height: calc(100dvh - 76px - env(safe-area-inset-bottom, 0px));
  background: #000;
}
@media (min-width: 790px) {
  .shorts-page { height: 100dvh; }
}
.shorts-scroller {
  height: 100%;
  overflow-y: auto;
  scroll-snap-type: y mandatory;
  overscroll-behavior: contain;
  scrollbar-width: none;
  outline: none;
}
.shorts-scroller::-webkit-scrollbar { display: none; }
.short-slide {
  height: 100%;
  scroll-snap-align: start;
  scroll-snap-stop: always;
  display: flex;
  align-items: center;
  justify-content: center;
}
.short-frame {
  position: relative;
  width: 100%;
  height: 100%;
  background: #111;
  overflow: hidden;
}
.short-embed-preload { visibility: hidden; }
@media (min-width: 790px) {
  .short-frame {
    width: auto;
    aspect-ratio: 9 / 16;
    max-width: 100%;
  }
}
.short-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  border: 0;
}
.short-poster { filter: brightness(0.85); }
.short-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.shorts-spinner {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  border: 3px solid rgb(255 255 255 / 25%);
  border-top-color: #fff;
  animation: shorts-spin 0.8s linear infinite;
}
@keyframes shorts-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .shorts-spinner { animation-duration: 2s; }
  .shorts-scroller { scroll-behavior: auto; }
}
.short-play-indicator {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  padding: 18px;
  border: 0;
  border-radius: 50%;
  background: rgb(0 0 0 / 45%);
  color: #fff;
  cursor: pointer;
}
.short-meta {
  position: absolute;
  left: 0;
  right: 76px;
  bottom: 0;
  padding: 48px 16px 20px;
  color: #fff;
  background: linear-gradient(transparent, rgb(0 0 0 / 65%));
  pointer-events: none;
}
.short-author { margin: 0 0 6px; font-weight: 700; font-size: 0.95rem; }
.short-title {
  margin: 0;
  font-size: 0.92rem;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.short-note { margin: 6px 0 0; font-size: 0.75rem; color: rgb(255 255 255 / 75%); }
.short-actions {
  position: absolute;
  right: 10px;
  bottom: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.short-actions button,
.short-actions a {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: #fff;
  font: inherit;
  font-size: 0.72rem;
  text-decoration: none;
  cursor: pointer;
  text-shadow: 0 1px 4px rgb(0 0 0 / 60%);
}
.short-actions svg {
  padding: 12px;
  border-radius: 50%;
  background: rgb(255 255 255 / 14%);
  backdrop-filter: blur(4px);
}
.short-actions button:hover svg,
.short-actions a:hover svg { background: rgb(255 255 255 / 26%); }
.shorts-state {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  color: #fff;
  text-align: center;
  overflow-y: auto;
}
.shorts-state p { margin: 0; }
.shorts-state-note { color: rgb(255 255 255 / 70%); font-size: 0.88rem; }
.shorts-error-title { font-size: 1.1rem; font-weight: 700; }
.shorts-retry {
  padding: 10px 22px;
  border: 0;
  border-radius: 999px;
  background: var(--accent-color);
  color: var(--on-accent);
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}
.short-end {
  flex-direction: column;
  gap: 16px;
  color: #fff;
}
@media (max-width: 789px) {
  .shorts-page { height: calc(100dvh - 52px - 64px - env(safe-area-inset-bottom, 0px)); }
}
</style>
