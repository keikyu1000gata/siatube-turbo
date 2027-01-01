// ブラウザ直接はしご: サーバー (Render等のデータセンターIP) が
// Piped / Invidious / YouTube に 429 で制限されたときの逃げ道。
// ユーザーの回線から直接インスタンスAPIを叩くので IP制限を受けにくい。
// Piped は CORS 対応が基本。Invidious は CORS 無効な所が多く その場合は
// ブラウザが応答を読めず失敗としてログに残る。

const SEED_PIPED = [
  "https://api.piped.private.coffee",
  "https://pipedapi.leptons.xyz",
  "https://pipedapi.reallyaweso.me",
  "https://pipedapi-libre.kavin.rocks",
  "https://pipedapi.ducks.party",
];
const SEED_INVIDIOUS = [
  "https://yt.chocolatemoo53.com",
  "https://invidious.tiekoetter.com",
];

let instanceCache = null;

export async function fetchInstanceLists() {
  if (instanceCache && Date.now() - instanceCache.at < 10 * 60 * 1000) return instanceCache;
  try {
    const res = await fetch("/api/turbo/instances");
    const data = await res.json();
    if (Array.isArray(data.piped) && data.piped.length) {
      instanceCache = { at: Date.now(), piped: data.piped, invidious: data.invidious || SEED_INVIDIOUS };
      return instanceCache;
    }
    throw new Error("一覧が空");
  } catch {
    instanceCache = { at: Date.now(), piped: SEED_PIPED, invidious: SEED_INVIDIOUS };
    return instanceCache;
  }
}

function heightOf(quality) {
  const match = String(quality || "").match(/(\d{3,4})p/);
  return match ? Number(match[1]) : 0;
}

export function normalizePipedClient(data, instance) {
  if (!data || typeof data !== "object" || data.error) return null;
  const muxed = [];
  const video = [];
  let hls = typeof data.hls === "string" && data.hls ? data.hls : null;
  for (const s of data.videoStreams || []) {
    if (!s?.url) continue;
    if (String(s.mimeType || "").includes("mpegurl")) {
      hls = hls || s.url;
      continue;
    }
    const entry = {
      url: s.url,
      quality: s.quality || (s.height ? `${s.height}p` : ""),
      height: s.height || heightOf(s.quality),
      mimeType: s.mimeType || "",
      bitrate: s.bitrate || null,
    };
    if (s.videoOnly === false) muxed.push(entry);
    else video.push(entry);
  }
  const audio = (data.audioStreams || [])
    .filter((s) => s?.url)
    .map((s) => ({ url: s.url, quality: s.quality || "", mimeType: s.mimeType || "", bitrate: s.bitrate || null }));
  if (!muxed.length && !video.length && !audio.length && !hls) return null;
  const byHeight = (a, b) => (b.height || 0) - (a.height || 0);
  return {
    kind: "piped", instance, title: data.title || "", hls,
    muxed: muxed.sort(byHeight), video: video.sort(byHeight),
    audio: audio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)),
  };
}

export function normalizeInvidiousClient(data, instance) {
  if (!data || typeof data !== "object" || data.error) return null;
  const muxed = (data.formatStreams || [])
    .filter((s) => s?.url)
    .map((s) => ({
      url: s.url, quality: s.qualityLabel || s.quality || "",
      height: heightOf(s.qualityLabel || s.quality), mimeType: s.type || "",
      bitrate: s.bitrate ? Number(s.bitrate) : null,
    }));
  const video = [];
  const audio = [];
  for (const s of data.adaptiveFormats || []) {
    if (!s?.url) continue;
    const entry = {
      url: s.url, quality: s.qualityLabel || s.quality || "",
      height: heightOf(s.qualityLabel || s.quality), mimeType: s.type || "",
      bitrate: s.bitrate ? Number(s.bitrate) : null,
    };
    if (String(s.type || "").startsWith("audio")) audio.push(entry);
    else video.push(entry);
  }
  const hls = typeof data.hlsUrl === "string" && data.hlsUrl ? data.hlsUrl : null;
  if (!muxed.length && !video.length && !audio.length && !hls) return null;
  const byHeight = (a, b) => (b.height || 0) - (a.height || 0);
  return {
    kind: "invidious", instance, title: data.title || "", hls,
    muxed: muxed.sort(byHeight), video: video.sort(byHeight),
    audio: audio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)),
  };
}

function reasonForStatus(status) {
  if (status === 429) return "429 レート制限 (この回線も制限されている)";
  if (status === 403) return "403 禁止 (Bot判定・地域制限の可能性)";
  if (status === 404) return "404 見つからない";
  if (status >= 500) return `${status} インスタンス側エラー`;
  return `HTTP ${status}`;
}

/**
 * ブラウザから直接はしごする。log は playbackLog を渡す。
 * 戻り値: { ok, stream, tried }
 */
export async function ladderDirect(videoId, { kind = "auto", skip = [], log = null, maxAttempts = 12, timeoutMs = 7000 } = {}) {
  const lists = await fetchInstanceLists();
  const skipSet = new Set(skip);
  const kinds = kind === "piped" ? ["piped"] : kind === "invidious" ? ["invidious"] : ["piped", "invidious"];
  // autoではPipedとInvidiousを交互に当てる (試行上限を片方で使い切らないため)
  const perKind = kinds.map((k) => (lists[k] || [])
    .filter((instance) => !skipSet.has(instance))
    .map((instance) => ({ kind: k, instance })));
  const queue = [];
  for (let i = 0; perKind.some((list) => i < list.length); i += 1) {
    for (const list of perKind) if (list[i]) queue.push(list[i]);
  }
  log?.info("ブラウザ直接はしご", `サーバー経由がだめだったため この回線から直接 ${Math.min(queue.length, maxAttempts)}件まで試します`);
  let tried = 0;
  for (const { kind: k, instance } of queue) {
    if (tried >= maxAttempts) break;
    tried += 1;
    const started = Date.now();
    const path = k === "piped"
      ? `/streams/${encodeURIComponent(videoId)}`
      : `/api/v1/videos/${encodeURIComponent(videoId)}?local=true`;
    try {
      const res = await fetch(instance + path, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const ms = Date.now() - started;
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        let detail = "";
        try { detail = JSON.parse(body)?.error || ""; } catch { detail = body.slice(0, 160); }
        log?.warn(
          `${k} ${host(instance)}`,
          reasonForStatus(res.status),
          `${ms}ms / 経路 ブラウザ直接 / HTTP ${res.status}${detail ? ` / 応答 ${String(detail).split("\n")[0].slice(0, 200)}` : ""}`,
        );
        continue;
      }
      const data = await res.json().catch(() => null);
      const stream = k === "piped" ? normalizePipedClient(data, instance) : normalizeInvidiousClient(data, instance);
      if (!stream) {
        log?.warn(`${k} ${host(instance)}`, "応答はあるが再生可能なストリームなし", `${ms}ms (ブラウザ直接)`);
        continue;
      }
      log?.ok(`${k} ${host(instance)}`, "ブラウザ直接で取得成功", `${ms}ms`);
      return { ok: true, stream, tried };
    } catch (error) {
      const ms = Date.now() - started;
      const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError";
      log?.warn(
        `${k} ${host(instance)}`,
        isTimeout ? "タイムアウト" : "接続失敗 (CORS無効・遮断・停止の可能性)",
        `${ms}ms / 経路 ブラウザ直接 / 例外 ${error?.name || "不明"} ${error?.message || ""} / 宛先 ${instance}${path} / ブラウザ仕様でHTTPステータスは取得不可`,
      );
    }
  }
  return { ok: false, stream: null, tried };
}

function host(url) {
  try { return new URL(url).host; } catch { return String(url); }
}
