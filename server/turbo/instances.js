// しあtube Turbo: Piped / Invidious 公開インスタンスの自動取得とはしご再生。
//
// 方針:
// - インスタンス一覧は公式の公開リストから自動取得する (10分キャッシュ)。
// - 一覧取得自体が失敗したときのために 既知の公開インスタンスを種として持つ。
// - 再生時は複数インスタンスへ順にはしごし 失敗理由をすべてログに残す。
//   「なぜ再生できないのか」が画面とAPIレスポンスの両方で分かるようにする。

export const PIPED_INSTANCES_URL = "https://piped-instances.kavin.rocks/";
export const PIPED_DOCS_URL =
  "https://raw.githubusercontent.com/TeamPiped/documentation/master/content/docs/public-instances/index.md";
export const INVIDIOUS_INSTANCES_URL = "https://api.invidious.io/instances.json";

// 一覧取得に失敗したときの種。公式ドキュメント掲載の公開インスタンス。
// 2026-12-26実測: 公開リスト掲載の多くは既に停止・API無効で 
// 生きていたのは api.piped.private.coffee と yt.chocolatemoo53.com のみ。
// 種は実測で生きていたものを先頭にし 残りは自動取得リストで補う。
export const SEED_PIPED = [
  "https://api.piped.private.coffee",
  "https://pipedapi.leptons.xyz",
  "https://pipedapi.reallyaweso.me",
  "https://pipedapi-libre.kavin.rocks",
  "https://pipedapi.ducks.party",
];

export const SEED_INVIDIOUS = [
  "https://yt.chocolatemoo53.com",
  "https://invidious.tiekoetter.com",
];

// 実測で生きていた既知の良インスタンス。最初に単独で当てる (失敗ログを減らす)。
const KNOWN_GOOD = new Set([
  "https://api.piped.private.coffee",
  "https://yt.chocolatemoo53.com",
]);

// IPプロキシ。環境変数で設定するとはしご取得がその経路を通る。
// TURBO_PROXY_URL: http://user:pass@host:port や socks5://host:port
// TURBO_PROXY_PREFIX: https://自分のworker.workers.dev/?url= のような前置き型
let proxyDispatcher = null;
let proxyDispatcherFor = "";
async function getProxyDispatcher() {
  const url = process.env.TURBO_PROXY_URL || "";
  if (!url) return null;
  if (proxyDispatcher && proxyDispatcherFor === url) return proxyDispatcher;
  const undici = await import("undici");
  proxyDispatcher = url.startsWith("socks")
    ? new undici.Socks5ProxyAgent(url)
    : new undici.ProxyAgent(url);
  proxyDispatcherFor = url;
  return proxyDispatcher;
}
export function proxyRouteLabel() {
  if (process.env.TURBO_PROXY_URL) return "プロキシ経由";
  if (process.env.TURBO_PROXY_PREFIX) return "プロキシ経由";
  return "サーバー経由";
}
function proxiedUrl(url) {
  const prefix = process.env.TURBO_PROXY_PREFIX || "";
  return prefix ? prefix + encodeURIComponent(url) : url;
}

const USER_AGENT = "siatube-turbo/3.0 (+https://github.com/keikyu1000gata/siatube-turbo)";
const CACHE_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 30 * 60 * 1000;
// DNS消滅・410廃止・オリジン死亡など すぐ直らない失敗は長く後回しにする
const HARD_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
const STREAM_CACHE_MS = 20 * 60 * 1000;
const streamCache = new Map(); // `${kind}:${videoId}` -> { at, result }
const inflight = new Map(); // 同時リクエストの重複はしご防止

let cache = null; // { at, piped: [], invidious: [], sources: [] }
const cooldownUntil = new Map(); // instance url -> timestamp
let lastGood = { piped: null, invidious: null };

function cleanUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function dedupe(list) {
  return [...new Set(list.filter(Boolean))];
}

export function parsePipedInstances(json) {
  if (!Array.isArray(json)) return [];
  // piped-instances.kavin.rocks は [{ name, api_url, locations, version, ... }]
  return dedupe(json.map((item) => cleanUrl(item?.api_url || item?.apiUrl || item?.url)));
}

export function parsePipedDocsMarkdown(text) {
  if (typeof text !== "string") return [];
  const urls = [];
  for (const match of text.matchAll(/https:\/\/[a-z0-9.-]*(?:piped|privacy)[a-z0-9.-]*/gi)) {
    const url = cleanUrl(match[0]);
    // フロントエンドではなく API らしいものだけ拾う
    if (url && /(pipedapi|piped-api|api\.piped|piped\.yt)/.test(url)) urls.push(url);
  }
  return dedupe(urls);
}

export function parseInvidiousInstances(json) {
  if (!Array.isArray(json)) return [];
  const scored = [];
  for (const entry of json) {
    const info = Array.isArray(entry) ? entry[1] : entry;
    if (!info || info.type !== "https") continue; // onion / i2p は通常回線から届かない
    const uri = cleanUrl(info.uri);
    if (!uri) continue;
    if (new URL(uri).hostname.endsWith(".ygg")) continue; // Yggdrasil専用は通常回線から届かない
    // api=false は /api/v1 が無効化されている (403 Endpoint disabled) ので除外する。
    if (info.api === false) continue;
    if (new URL(uri).hostname.includes("-ygg.")) continue; // Yggdrasil経由前提のものも除外
    const score = (info.api ? 2 : 0) + (info.cors ? 1 : 0);
    scored.push({ uri, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return dedupe(scored.map((s) => s.uri));
}

async function fetchText(fetchImpl, url, timeoutMs) {
  const res = await fetchImpl(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json, text/plain, */*" },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function fetchInstances({ fetchImpl = fetch, force = false, timeoutMs = 4000 } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache;
  const sources = [];

  let piped = [];
  try {
    piped = parsePipedInstances(JSON.parse(await fetchText(fetchImpl, PIPED_INSTANCES_URL, timeoutMs)));
    sources.push({ source: "piped-instances", ok: piped.length > 0, count: piped.length });
  } catch (error) {
    sources.push({ source: "piped-instances", ok: false, error: describeError(error) });
  }
  if (piped.length === 0) {
    try {
      piped = parsePipedDocsMarkdown(await fetchText(fetchImpl, PIPED_DOCS_URL, timeoutMs));
      sources.push({ source: "piped-docs", ok: piped.length > 0, count: piped.length });
    } catch (error) {
      sources.push({ source: "piped-docs", ok: false, error: describeError(error) });
    }
  }
  if (piped.length === 0) {
    piped = [...SEED_PIPED];
    sources.push({ source: "seed", ok: true, count: piped.length, note: "一覧取得失敗のため内蔵リストを使用" });
  } else {
    // 取得できた一覧に種も混ぜて はしご先を増やす (重複は除去)。
    piped = dedupe([...SEED_PIPED, ...piped]);
  }

  let invidious = [];
  try {
    invidious = parseInvidiousInstances(JSON.parse(await fetchText(fetchImpl, INVIDIOUS_INSTANCES_URL, timeoutMs)));
    sources.push({ source: "invidious-instances", ok: invidious.length > 0, count: invidious.length });
  } catch (error) {
    sources.push({ source: "invidious-instances", ok: false, error: describeError(error) });
  }
  if (invidious.length === 0) {
    invidious = [...SEED_INVIDIOUS];
    sources.push({ source: "seed", ok: true, count: invidious.length, note: "一覧取得失敗のため内蔵リストを使用" });
  } else {
    invidious = dedupe([...SEED_INVIDIOUS, ...invidious]);
  }

  cache = { at: Date.now(), piped, invidious, sources };
  return cache;
}

// --- 失敗理由の分類 -------------------------------------------------------

export function describeError(error) {
  if (!error) return "不明なエラー";
  if (error.name === "TimeoutError" || error.name === "AbortError") return "タイムアウト (応答が遅すぎる)";
  const cause = error.cause;
  const code = cause?.code || error.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "DNS解決失敗 (ドメインが消えている可能性)";
  if (code === "ECONNREFUSED") return "接続拒否 (サーバー停止中)";
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return "接続が途中で切断された";
  if (code && String(code).startsWith("CERT")) return "TLS証明書エラー";
  return String(error.message || error).slice(0, 200);
}

export function describeErrorDetail(error) {
  if (!error) return "";
  const cause = error.cause || {};
  const parts = [
    error.name && error.name !== "Error" ? `例外 ${error.name}` : "",
    cause.code || error.code ? `コード ${cause.code || error.code}` : "",
    cause.syscall ? `操作 ${cause.syscall}` : "",
    cause.hostname ? `ホスト ${cause.hostname}` : "",
    cause.message && cause.message !== error.message ? cause.message : "",
    error.message || "",
  ].filter(Boolean);
  return [...new Set(parts)].join(" / ").slice(0, 300);
}

export function classifyHttpFailure(status, bodyText = "") {
  const body = String(bodyText).slice(0, 500);
  if (status === 403) return "403 禁止 (Bot判定・地域制限・API無効の可能性)";
  if (status === 410) return "410 廃止済み (このインスタンスのAPIは終了している)";
  if (status === 404) return "404 見つからない (動画削除・非公開 またはAPIパス無効)";
  if (status === 429) return "429 レート制限 (インスタンスが混雑/制限中)";
  if (status === 500 || status === 502 || status === 503 || status === 504)
    return `${status} インスタンス側エラー (YouTube側にブロックされている可能性)`;
  if (status >= 520 && status <= 530) return `${status} オリジン到達不可 (Cloudflare経由で本体が落ちている)`;
  if (/sign in to confirm|not a bot|bot/i.test(body)) return "YouTubeのBot判定に引っかかっている";
  if (/private|unavailable|removed/i.test(body)) return "動画が非公開・削除済み・利用不可";
  return `HTTP ${status}`;
}

function extractErrorMessage(json, text) {
  if (json && typeof json === "object") {
    const msg = json.error || json.message || json.errorMessage;
    if (typeof msg === "string" && msg) return msg.slice(0, 200);
  }
  const trimmed = String(text || "").trim();
  if (trimmed && !trimmed.startsWith("<")) return trimmed.slice(0, 200);
  return "";
}

// --- ストリーム正規化 -----------------------------------------------------

function heightOf(quality) {
  const match = String(quality || "").match(/(\d{3,4})p/);
  return match ? Number(match[1]) : 0;
}


// Pipedの画像プロキシURL (proxy.xxx/PATH?host=yt3.ggpht.com) を直接URLに戻す。
// サーバー側の画像取得はYouTube系ホストだけ許可しているため プロキシ経由だと弾かれる。
export function unwrapPipedProxyUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.searchParams.get("host");
    if (host && /(^|\.)(ytimg|youtube|ggpht|googleusercontent)\.com$/i.test(host)) {
      return `https://${host}${parsed.pathname}`;
    }
  } catch {}
  return url || "";
}

export function normalizePiped(data, instance) {
  if (!data || typeof data !== "object") return null;
  if (data.error) return null;
  const muxed = [];
  const video = [];
  let hlsFromStreams = null;
  for (const s of data.videoStreams || []) {
    if (!s?.url) continue;
    if (String(s.mimeType || "").includes("mpegurl")) {
      hlsFromStreams = hlsFromStreams || s.url;
      continue;
    }
    const entry = {
      url: s.url,
      quality: s.quality || (s.height ? `${s.height}p` : ""),
      height: s.height || heightOf(s.quality),
      mimeType: s.mimeType || "",
      codec: s.codec || "",
      fps: s.fps || null,
      bitrate: s.bitrate || null,
    };
    // videoOnly=false は音声込み (muxed)。Piped では主に 360p 等。
    if (s.videoOnly === false) muxed.push(entry);
    else video.push(entry);
  }
  const audio = (data.audioStreams || [])
    .filter((s) => s?.url)
    .map((s) => ({
      url: s.url,
      quality: s.quality || "",
      mimeType: s.mimeType || "",
      codec: s.codec || "",
      bitrate: s.bitrate || null,
    }));
  const hls = (typeof data.hls === "string" && data.hls ? data.hls : null) || hlsFromStreams;
  if (!muxed.length && !video.length && !audio.length && !hls) return null;
  const byHeightDesc = (a, b) => (b.height || 0) - (a.height || 0);
  return {
    kind: "piped",
    instance,
    title: data.title || "",
    author: data.uploader || "",
    duration: data.duration ?? null,
    livestream: !!data.livestream,
    meta: {
      uploaderId: String(data.uploaderUrl || "").match(/\/channel\/([\w-]+)/)?.[1] || "",
      avatar: unwrapPipedProxyUrl(data.uploaderAvatar || ""),
      views: data.views ?? null,
      likes: data.likes ?? null,
      description: data.description || "",
      uploadDate: data.uploadDate || "",
    },
    related: (data.relatedStreams || [])
      .map((item) => normalizePipedSearchItem(item))
      .filter(Boolean)
      .slice(0, 20),
    hls,
    muxed: muxed.sort(byHeightDesc),
    video: video.sort(byHeightDesc),
    audio: audio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)),
  };
}

export function normalizeInvidious(data, instance) {
  if (!data || typeof data !== "object" || data.error) return null;
  const muxed = (data.formatStreams || [])
    .filter((s) => s?.url)
    .map((s) => ({
      url: s.url,
      quality: s.qualityLabel || s.quality || "",
      height: heightOf(s.qualityLabel || s.quality),
      mimeType: s.type || "",
      codec: "",
      fps: s.fps || null,
      bitrate: s.bitrate ? Number(s.bitrate) : null,
    }));
  const video = [];
  const audio = [];
  for (const s of data.adaptiveFormats || []) {
    if (!s?.url) continue;
    const type = String(s.type || "");
    const entry = {
      url: s.url,
      quality: s.qualityLabel || s.quality || "",
      height: heightOf(s.qualityLabel || s.quality),
      mimeType: type,
      codec: "",
      fps: s.fps || null,
      bitrate: s.bitrate ? Number(s.bitrate) : null,
    };
    if (type.startsWith("audio")) audio.push(entry);
    else video.push(entry);
  }
  const hls = typeof data.hlsUrl === "string" && data.hlsUrl ? data.hlsUrl : null;
  if (!muxed.length && !video.length && !audio.length && !hls) return null;
  const byHeightDesc = (a, b) => (b.height || 0) - (a.height || 0);
  return {
    kind: "invidious",
    instance,
    title: data.title || "",
    author: data.author || "",
    duration: data.lengthSeconds ?? null,
    livestream: !!data.liveNow,
    meta: {
      uploaderId: data.authorId || "",
      avatar: data.authorThumbnails?.at(-1)?.url || "",
      views: data.viewCount ?? null,
      likes: data.likeCount ?? null,
      description: data.description || "",
      uploadDate: data.publishedText || "",
    },
    related: (data.recommendedVideos || [])
      .map((item) => normalizeInvidiousSearchItem(item))
      .filter(Boolean)
      .slice(0, 20),
    hls,
    muxed: muxed.sort(byHeightDesc),
    video: video.sort(byHeightDesc),
    audio: audio.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)),
  };
}

// --- はしご ---------------------------------------------------------------

function orderInstances(kind, list, skip) {
  const now = Date.now();
  const usable = list.filter((url) => !skip.has(url));
  const fresh = usable.filter((url) => (cooldownUntil.get(url) || 0) <= now);
  const cooling = usable.filter((url) => (cooldownUntil.get(url) || 0) > now);
  const ordered = [...fresh, ...cooling];
  const good = lastGood[kind];
  if (good && ordered.includes(good)) {
    return [good, ...ordered.filter((url) => url !== good)];
  }
  return ordered;
}

async function attemptStream(fetchImpl, kind, instance, videoId, timeoutMs, externalSignal = null) {
  const started = Date.now();
  const path =
    kind === "piped"
      ? `/streams/${encodeURIComponent(videoId)}`
      : `/api/v1/videos/${encodeURIComponent(videoId)}?local=true`;
  try {
    const dispatcher = fetchImpl === fetch ? await getProxyDispatcher().catch(() => null) : null;
    const res = await fetchImpl(proxiedUrl(instance + path), {
      ...(dispatcher ? { dispatcher } : {}),
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: externalSignal
        ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const ms = Date.now() - started;
    if (!res.ok) {
      const detail = extractErrorMessage(json, text);
      return {
        ok: false,
        log: {
          kind, instance, ok: false, status: res.status, ms,
          reason: classifyHttpFailure(res.status, detail || text),
          ...(detail ? { detail } : {}),
        },
      };
    }
    if (!json) {
      return {
        ok: false,
        log: { kind, instance, ok: false, status: res.status, ms, reason: "JSONではない応答 (Botチェック画面やHTMLが返っている可能性)", detail: `応答先頭 ${text.slice(0, 160).replace(/\s+/g, " ")}` },
      };
    }
    const normalized = kind === "piped" ? normalizePiped(json, instance) : normalizeInvidious(json, instance);
    if (!normalized) {
      const detail = extractErrorMessage(json, text);
      return {
        ok: false,
        log: {
          kind, instance, ok: false, status: res.status, ms,
          reason: detail ? `ストリームなし: ${detail}` : "応答はあるが再生可能なストリームが含まれていない",
          ...(detail ? { detail } : {}),
        },
      };
    }
    return {
      ok: true,
      stream: normalized,
      log: { kind, instance, ok: true, status: res.status, ms, reason: "取得成功" },
    };
  } catch (error) {
    const abortedByWinner = externalSignal?.aborted;
    return {
      ok: false,
      abortedByWinner,
      log: {
        kind, instance, ok: false, status: null, ms: Date.now() - started,
        reason: abortedByWinner ? "より速いインスタンスが成功したため中断" : describeError(error),
        ...(abortedByWinner ? {} : { detail: `${describeErrorDetail(error)} / 経路 ${proxyRouteLabel()} / 宛先 ${instance}${path}` }),
      },
    };
  }
}

/**
 * インスタンスをはしごしてストリームを探す。
 * kind: "piped" | "invidious" | "auto" (Piped優先 だめならInvidious)
 * 3件ずつ並行に試し 最初に成功したものを採用する。失敗は全部 log に残る。
 */
export async function ladderStream(videoId, options = {}) {
  const kind = options.kind || "auto";
  const skip = options.skip || [];
  // skip指定なしの通常取得はキャッシュして インスタンスへの負荷と429を減らす
  if (!skip.length && !options.instances && !options.fetchImpl) {
    const key = `${kind}:${videoId}`;
    const hit = streamCache.get(key);
    if (hit && Date.now() - hit.at < STREAM_CACHE_MS) {
      return {
        ...hit.result,
        log: [...hit.result.log, { kind, instance: hit.result.stream.instance, ok: true, status: null, ms: 0, reason: "キャッシュから返却 (インスタンスへ再問い合わせなし)" }],
        cached: true,
      };
    }
    if (inflight.has(key)) return inflight.get(key);
    const promise = ladderStreamUncached(videoId, options)
      .then((result) => {
        if (result.ok) streamCache.set(key, { at: Date.now(), result });
        return result;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  }
  return ladderStreamUncached(videoId, options);
}

async function ladderStreamUncached(videoId, {
  kind = "auto",
  skip = [],
  fetchImpl = fetch,
  instances = null,
  maxAttempts = 15,
  timeoutMs = 6000,
  batchSize = 3,
  onEvent = null,
} = {}) {
  const lists = instances || (await fetchInstances({ fetchImpl }));
  const skipSet = new Set(skip.map(cleanUrl).filter(Boolean));
  const kinds = kind === "piped" ? ["piped"] : kind === "invidious" ? ["invidious"] : ["piped", "invidious"];
  // autoではPipedとInvidiousを交互に当てる。片方を全件試すと試行上限を
  // 使い切って 生きているもう片方に届かないことがあるため。
  const perKind = kinds.map((k) => orderInstances(k, lists[k] || [], skipSet).map((url) => ({ kind: k, instance: url })));
  const queue = [];
  for (let i = 0; perKind.some((list) => i < list.length); i += 1) {
    for (const list of perKind) if (list[i]) queue.push(list[i]);
  }

  const log = [];
  let attempts = 0;
  onEvent?.({ type: "start", totalCandidates: queue.length, kind });
  for (let i = 0; i < queue.length && attempts < maxAttempts;) {
    // 先頭が既知の良インスタンス/前回成功なら単独で当てる。
    // 成功すれば死んだインスタンスの失敗ログが並ばずに済む。
    const first = queue[i];
    const solo = i === 0 && (KNOWN_GOOD.has(first.instance) || lastGood[first.kind] === first.instance);
    const size = solo ? 1 : batchSize;
    const batch = queue.slice(i, i + size).slice(0, maxAttempts - attempts);
    i += batch.length;
    for (const { kind: k, instance } of batch) {
      attempts += 1;
      onEvent?.({ type: "attempt-start", kind: k, instance, attempt: attempts, totalCandidates: queue.length });
    }
    const controllers = batch.map(() => new AbortController());
    const pending = new Map(
      batch.map(({ kind: k, instance }, idx) => [
        idx,
        attemptStream(fetchImpl, k, instance, videoId, timeoutMs, controllers[idx].signal).then(
          (result) => ({ idx, result }),
        ),
      ]),
    );
    const results = [];
    while (pending.size) {
      const { idx, result } = await Promise.race(pending.values());
      pending.delete(idx);
      results.push(result);
      if (result.ok) {
        // 勝者が決まったら残りは中断して待たない。ログには中断として残す。
        for (const [otherIdx, promise] of pending) {
          controllers[otherIdx].abort();
          results.push(await promise.then(({ result: r }) => r));
        }
        pending.clear();
      }
    }
    for (const result of results) {
      log.push(result.log);
      onEvent?.({ type: "attempt", log: result.log });
      if (result.ok) {
        lastGood[result.stream.kind] = result.stream.instance;
        cooldownUntil.delete(result.stream.instance);
      } else if (!result.abortedByWinner) {
        const hard = [410, 521, 525].includes(result.log.status) || /DNS|廃止|到達不可/.test(result.log.reason || "");
        const cooldown = result.log.status === 429
          ? RATE_LIMIT_COOLDOWN_MS
          : hard ? HARD_COOLDOWN_MS : COOLDOWN_MS;
        cooldownUntil.set(result.log.instance, Date.now() + cooldown);
      }
    }
    const winner = results.find((r) => r.ok);
    if (winner) {
      return { ok: true, stream: winner.stream, log, tried: attempts, totalCandidates: queue.length };
    }
  }
  return {
    ok: false,
    stream: null,
    log,
    tried: attempts,
    totalCandidates: queue.length,
    reason:
      attempts === 0
        ? "候補インスタンスがありません (一覧取得失敗 または全て除外指定)"
        : `${attempts}件のインスタンスを試しましたが 再生可能なストリームを取得できませんでした`,
  };
}

// --- ショート用フィード ---------------------------------------------------

function normalizePipedSearchItem(item) {
  const id = String(item?.url || "").match(/[?&]v=([\w-]{11})/)?.[1];
  if (!id) return null;
  return {
    videoId: id,
    title: item.title || "",
    author: item.uploaderName || "",
    channelId: String(item.uploaderUrl || "").match(/\/channel\/([\w-]+)/)?.[1] || "",
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration: item.duration ?? null,
    views: item.views ?? null,
    uploaded: item.uploadedDate || "",
  };
}

function normalizeInvidiousSearchItem(item) {
  if (!item?.videoId || !/^[\w-]{11}$/.test(item.videoId)) return null;
  return {
    videoId: item.videoId,
    title: item.title || "",
    author: item.author || "",
    channelId: item.authorId || "",
    thumbnail: `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`,
    duration: item.lengthSeconds ?? null,
    views: item.viewCount ?? null,
    uploaded: item.publishedText || "",
  };
}

export async function ladderShorts(query = "#shorts", options = {}) {
  return ladderSearch(query, { ...options, shortsOnly: true });
}

/** 検索もインスタンスをはしごする。YouTube直叩きが429のときのフォールバック。 */
export async function ladderSearch(query, {
  fetchImpl = fetch,
  instances = null,
  maxAttempts = 9,
  timeoutMs = 6000,
  shortsOnly = false,
} = {}) {
  const cacheKey = `${shortsOnly ? "shorts" : "search"}:${query}`;
  const hit = searchCache.get(cacheKey);
  if (!instances && hit && Date.now() - hit.at < SEARCH_CACHE_MS) {
    return { ...hit.result, cached: true };
  }
  const lists = instances || (await fetchInstances({ fetchImpl }));
  const perKind = ["piped", "invidious"].map((kind) =>
    orderInstances(kind, lists[kind] || [], new Set()).map((instance) => ({ kind, instance })));
  const queue = [];
  for (let i = 0; perKind.some((list) => i < list.length); i += 1) {
    for (const list of perKind) if (list[i]) queue.push(list[i]);
  }
  const log = [];
  let attempts = 0;
  const attemptOne = async ({ kind, instance }) => {
    const started = Date.now();
    const path =
      kind === "piped"
        ? `/search?q=${encodeURIComponent(query)}&filter=videos`
        : `/api/v1/search?q=${encodeURIComponent(query)}&type=video`;
    try {
      const res = await fetchImpl(instance + path, {
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      const ms = Date.now() - started;
      if (!res.ok || !json) {
        cooldownUntil.set(instance, Date.now() + COOLDOWN_MS);
        return { ok: false, log: { kind, instance, ok: false, status: res.status, ms, reason: classifyHttpFailure(res.status, text) } };
      }
      const rawItems = kind === "piped" ? json.items || [] : Array.isArray(json) ? json : [];
      const items = rawItems
        .map((item) => (kind === "piped" ? normalizePipedSearchItem(item) : normalizeInvidiousSearchItem(item)))
        .filter(Boolean)
        .filter((item) => !shortsOnly || item.duration == null || item.duration <= 183);
      if (!items.length) {
        return { ok: false, log: { kind, instance, ok: false, status: res.status, ms, reason: shortsOnly ? "検索結果にショート相当の動画がなかった" : "検索結果が空だった" } };
      }
      return { ok: true, items, source: { kind, instance }, log: { kind, instance, ok: true, status: res.status, ms, reason: `${items.length}件取得` } };
    } catch (error) {
      cooldownUntil.set(instance, Date.now() + COOLDOWN_MS);
      return { ok: false, log: { kind, instance, ok: false, status: null, ms: Date.now() - started, reason: describeError(error) } };
    }
  };
  // 既知の良インスタンスが先頭なら単独 以降は3件並行で当てる
  for (let i = 0; i < queue.length && attempts < maxAttempts;) {
    const solo = i === 0 && (KNOWN_GOOD.has(queue[0].instance) || lastGood[queue[0].kind] === queue[0].instance);
    const batch = queue.slice(i, i + (solo ? 1 : 3)).slice(0, maxAttempts - attempts);
    i += batch.length;
    attempts += batch.length;
    const results = await Promise.all(batch.map(attemptOne));
    for (const r of results) log.push(r.log);
    const winner = results.find((r) => r.ok);
    if (winner) {
      lastGood[winner.source.kind] = winner.source.instance;
      const result = { ok: true, items: winner.items, source: winner.source, log };
      if (!instances) searchCache.set(cacheKey, { at: Date.now(), result });
      return result;
    }
  }
  return { ok: false, items: [], source: null, log, reason: "どのインスタンスからも検索結果を取得できませんでした" };
}


/** コメントとチャンネル情報もインスタンスをはしごする。 */
async function ladderJson(pathForKind, extract, { fetchImpl = fetch, maxAttempts = 6, timeoutMs = 6000 } = {}) {
  const lists = await fetchInstances({ fetchImpl });
  const perKind = ["piped", "invidious"].map((kind) =>
    orderInstances(kind, lists[kind] || [], new Set()).map((instance) => ({ kind, instance })));
  const queue = [];
  for (let i = 0; perKind.some((list) => i < list.length); i += 1) {
    for (const list of perKind) if (list[i]) queue.push(list[i]);
  }
  const log = [];
  for (const { kind, instance } of queue.slice(0, maxAttempts)) {
    const started = Date.now();
    const path = pathForKind(kind);
    try {
      const dispatcher = fetchImpl === fetch ? await getProxyDispatcher().catch(() => null) : null;
      const res = await fetchImpl(proxiedUrl(instance + path), {
        ...(dispatcher ? { dispatcher } : {}),
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      const ms = Date.now() - started;
      const value = res.ok && json ? extract(kind, json) : null;
      if (!value) {
        log.push({ kind, instance, ok: false, status: res.status, ms, reason: classifyHttpFailure(res.status, text) });
        continue;
      }
      log.push({ kind, instance, ok: true, status: res.status, ms, reason: "取得成功" });
      return { ok: true, value, source: { kind, instance }, log };
    } catch (error) {
      log.push({ kind, instance, ok: false, status: null, ms: Date.now() - started, reason: describeError(error), detail: describeErrorDetail(error) });
    }
  }
  return { ok: false, value: null, source: null, log };
}

export function cleanCommentText(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/:[^:\s]{1,40}:/g, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function ladderComments(videoId, options = {}) {
  return ladderJson(
    (kind) => kind === "piped"
      ? `/comments/${encodeURIComponent(videoId)}`
      : `/api/v1/comments/${encodeURIComponent(videoId)}`,
    (kind, json) => {
      const raw = json.comments || [];
      if (!raw.length) return null;
      return raw.map((c) => ({
        commentId: c.commentId || c.comment_id || null,
        text: cleanCommentText(c.commentText || c.content || ""),
        publishedTime: c.commentedTime || c.publishedText || null,
        author: {
          channelId: String(c.commentorUrl || c.authorId || "").replace("/channel/", "") || null,
          name: c.author || null,
          avatar: c.thumbnail || c.authorThumbnail || null,
        },
        likes: { text: String(c.likeCount ?? 0), count: c.likeCount ?? 0 },
        replies: { text: "0", count: c.replyCount ?? 0 },
        replyContinuation: null,
      }));
    },
    options,
  );
}

export async function ladderChannel(channelId, options = {}) {
  if (!channelId) return { ok: false, value: null, source: null, log: [] };
  return ladderJson(
    (kind) => kind === "piped"
      ? `/channel/${encodeURIComponent(channelId)}`
      : `/api/v1/channels/${encodeURIComponent(channelId)}`,
    (kind, json) => {
      const name = json.name || json.author || "";
      if (!name) return null;
      const subs = json.subscriberCount ?? json.subCount ?? null;
      return {
        name,
        avatar: unwrapPipedProxyUrl(json.avatarUrl || json.authorThumbnails?.[json.authorThumbnails.length - 1]?.url || ""),
        subscribers: subs != null && subs >= 0 ? `${Number(subs).toLocaleString("ja-JP")} 人` : "",
      };
    },
    options,
  );
}

// YouTube直叩きが429等で死んでいる間は 直叩きを飛ばして最初から
// はしごへ行く (毎回数秒待ってから失敗するのを避ける高速化)。
let directCooldownUntil = 0;
export function noteYouTubeDirectFailure() {
  directCooldownUntil = Date.now() + 10 * 60 * 1000;
}
export function youTubeDirectCoolingDown() {
  return Date.now() < directCooldownUntil;
}

const searchCache = new Map();
const SEARCH_CACHE_MS = 5 * 60 * 1000;

export function _resetTurboStateForTests() {
  cache = null;
  streamCache.clear();
  inflight.clear();
  cooldownUntil.clear();
  searchCache.clear();
  directCooldownUntil = 0;
  lastGood = { piped: null, invidious: null };
}

export async function ladderVideoMeta(videoId, options = {}) {
  const result = await ladderJson(
    (kind) => kind === "piped"
      ? `/streams/${encodeURIComponent(videoId)}`
      : `/api/v1/videos/${encodeURIComponent(videoId)}`,
    (kind, json) => {
      const likes = json.likes ?? json.likeCount ?? null;
      if (likes == null) return null;
      return { likes, views: json.views ?? json.viewCount ?? null, title: json.title || "" };
    },
    options,
  );
  if (result.ok) return result;
  try {
    const res = await fetch(`https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(videoId)}`, {
      signal: AbortSignal.timeout(6000),
    });
    const json = await res.json();
    if (json.likes != null) {
      return { ok: true, value: { likes: json.likes, views: json.viewCount ?? null, title: "" }, source: { kind: "ryd", instance: "returnyoutubedislikeapi.com" }, log: result.log };
    }
  } catch {}
  return result;
}

export async function ladderCounts(videoId, options = {}) {
  const [meta, comments] = await Promise.all([
    ladderVideoMeta(videoId, options).catch(() => null),
    ladderComments(videoId, options).catch(() => null),
  ]);
  return {
    ok: Boolean(meta?.ok || comments?.ok),
    likes: meta?.ok ? meta.value.likes : null,
    views: meta?.ok ? meta.value.views : null,
    comments: comments?.ok ? comments.value.length : null,
  };
}
