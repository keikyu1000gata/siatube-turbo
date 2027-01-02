import { Router } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { binary } from "./binary.js";
import { ladderStream } from "./turbo/instances.js";
import { writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const pending = new Map();
const router = Router();

function captions(groups) {
  return Object.fromEntries(Object.entries(groups || {}).map(([language, items]) => [
    language, { captions: items.filter(item => item.ext === "vtt").map(({ name, ext, url }) => ({ name, ext, url })) },
  ]));
}

export function streamData(info) {
  const streams = { muxed: [], videoOnly: [], audioByLanguage: Object.create(null) };
  const m3u8 = { list: [] };
  for (const format of info.formats || []) {
    const { url, protocol, ext, width, height, fps, vcodec, acodec, resolution, language, tbr, filesize } = format;
    if (!url?.startsWith("https://") || format.has_drm) continue;
    const stream = { url, protocol, ext, width, height, fps, vcodec, acodec, resolution,
      language, bitrate: Math.round((tbr || 0) * 1000), filesize, formatId: format.format_id };
    const video = vcodec && vcodec !== "none";
    const audio = acodec && acodec !== "none";
    if (protocol?.startsWith("m3u8")) m3u8.list.push(stream);
    else if (video && audio) streams.muxed.push(stream);
    else if (video) streams.videoOnly.push(stream);
    else if (audio) (streams.audioByLanguage[language || "und"] ??= { streams: [] }).streams.push(stream);
  }
  return { streams, m3u8, subtitles: {
    manualByLanguage: captions(info.subtitles), automaticByLanguage: captions(info.automatic_captions),
  } };
}

const CLIENTS = ["android_vr", "ios", "tv", "web_safari", "mweb", "default"];
const cache = new Map();
let cookiesPath = null;
function ensureCookies() {
  if (process.env.YTDLP_COOKIES_FILE) return process.env.YTDLP_COOKIES_FILE;
  if (!process.env.YTDLP_COOKIES_B64) return null;
  if (!cookiesPath) {
    cookiesPath = join(tmpdir(), "siatube-ytdlp-cookies.txt");
    writeFileSync(cookiesPath, Buffer.from(process.env.YTDLP_COOKIES_B64, "base64"));
  }
  return existsSync(cookiesPath) ? cookiesPath : null;
}
function classify(stderr) {
  const s = String(stderr || "");
  if (/Sign in to confirm|not a bot/i.test(s)) return "YouTubeのBot判定";
  if (/429|Too Many Requests/i.test(s)) return "429レート制限";
  if (/timed out|timeout/i.test(s)) return "タイムアウト";
  if (/Private video|unavailable/i.test(s)) return "非公開か削除済み";
  return s.split("\n").filter(Boolean).pop()?.slice(0, 200) || "不明";
}
async function extractOnce(id, client) {
  const args = [
    "--ignore-config", "--no-playlist", "--no-cache-dir", "--dump-single-json",
    "--no-warnings", "--socket-timeout", "10", "--retries", "1",
    "--js-runtimes", "node",
    "--extractor-args", `youtube:player_client=${client}`,
  ];
  if (process.env.TURBO_PROXY_URL) args.push("--proxy", process.env.TURBO_PROXY_URL);
  const cookies = ensureCookies();
  if (cookies) args.push("--cookies", cookies);
  args.push("https://www.youtube.com/watch?v=" + id);
  const { stdout } = await run(binary, args, { timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
  const info = JSON.parse(stdout);
  const data = streamData(info);
  data.likes = info.like_count ?? null;
  data.views = info.view_count ?? null;
  return data;
}
function ladderToType2(stream) {
  const conv = (list) => (list || []).map((s) => ({
    url: s.url, protocol: "https", ext: s.mimeType?.includes("webm") ? "webm" : "mp4",
    width: s.width, height: s.height, fps: s.fps, vcodec: s.codec || "avc1", acodec: "mp4a",
    resolution: s.qualityLabel || (s.height ? `${s.height}p` : ""), language: null,
    bitrate: s.bitrate || 0, filesize: null, formatId: s.itag || "ladder",
  }));
  return {
    streams: {
      muxed: conv(stream.muxed),
      videoOnly: conv(stream.video),
      audioByLanguage: { und: { streams: conv(stream.audio).map((s) => ({ ...s, vcodec: "none" })) } },
    },
    m3u8: { list: stream.hls ? [{ url: stream.hls, protocol: "m3u8_native", ext: "mp4" }] : [] },
    subtitles: { manualByLanguage: {}, automaticByLanguage: {} },
    likes: stream.meta?.likes ?? null,
  };
}
async function extract(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < 20 * 60 * 1000) return hit.value;
  const log = [];
  const attempts = CLIENTS.map(async (client) => {
    const started = Date.now();
    try {
      const value = await extractOnce(id, client);
      if (value.streams.muxed.length || value.streams.videoOnly.length) {
        return { client, ok: true, ms: Date.now() - started, value };
      }
      return { client, ok: false, ms: Date.now() - started, reason: "ストリームなし" };
    } catch (error) {
      return { client, ok: false, ms: Date.now() - started, reason: classify(error.stderr || error.message) };
    }
  });
  const winner = await new Promise((resolve) => {
    let remaining = attempts.length;
    for (const attempt of attempts) {
      attempt.then((result) => {
        log.push({ client: result.client, ok: result.ok, ms: result.ms, ...(result.reason ? { reason: result.reason } : {}) });
        if (result.ok) resolve(result);
        else if (--remaining === 0) resolve(null);
      });
    }
  });
  if (winner) {
    winner.value.source = `yt-dlp (${winner.client})`;
    winner.value.log = log;
    cache.set(id, { at: Date.now(), value: winner.value });
    return winner.value;
  }
  // yt-dlp全滅時ははしご結果をtype2形式で返す。モード自体は再生できる形にする。
  const ladder = await ladderStream(id, { kind: "auto" }).catch(() => null);
  if (ladder?.ok && ladder.stream) {
    const value = ladderToType2(ladder.stream);
    value.source = `はしご代替 (${ladder.stream.kind} ${ladder.stream.instance})`;
    value.log = log;
    cache.set(id, { at: Date.now(), value });
    return value;
  }
  const error = new Error("yt-dlp could not retrieve this video");
  error.log = log;
  throw error;
}

router.get("/status", (_req, res) => {
  res.set("Cache-Control", "no-store").json({ status: "ok", processing: { count: pending.size } });
});
router.param("id", (req, res, next, id) => {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return res.status(400).json({ error: "Invalid video ID" });
  next();
});
router.get("/youtubeeducation/:id", (req, res) => {
  const params = new URLSearchParams(process.env.YOUTUBE_EDUCATION_PARAMS || "");
  const host = params.size ? "www.youtubeeducation.com" : "www.youtube.com";
  res.json({ url: "https://" + host + "/embed/" + req.params.id + "?" + params });
});
router.get(["/:id", "/:id/type2"], async (req, res) => {
  const { id } = req.params;
  if (!pending.has(id)) {
    if (pending.size >= 3) return res.status(429).json({ error: "Stream server busy" });
    pending.set(id, extract(id).finally(() => pending.delete(id)));
  }
  try {
    res.set("Cache-Control", "no-store").json(await pending.get(id));
  } catch (error) {
    res.status(502).json({ error: "yt-dlp could not retrieve this video", log: error.log || [] });
  }
});
export default router;
