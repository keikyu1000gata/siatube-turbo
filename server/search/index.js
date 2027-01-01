import { createApiResponseCache } from "../shared/api-response-cache.js";
import express from "express";
import { extractYouTubeData } from "./youtube-response-parser.js";
import { imageModeMiddleware } from "../shared/image-mode.js";
import { createImageEncoder, hydrateImageFields } from "../shared/image-base64.js";
import {
  REQUEST_CLIENTS,
  createSearchHeaders,
} from "../shared/youtube-request-config.js";
import { isRawResponseRequested } from "../shared/raw-response.js";
import { withRequestLimits } from "../shared/request-limits.js";
import { ladderSearch, noteYouTubeDirectFailure, youTubeDirectCoolingDown } from "../turbo/instances.js";

function formatDuration(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return "";
  const s = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${m}:${String(ss).padStart(2, "0")}`;
}

// YouTube直叩きが429等で死んだとき Piped/Invidiousはしごで検索する
async function searchFallback(req, res, q) {
  if (!q) return false;
  try {
    const result = await ladderSearch(String(q));
    if (!result.ok || !result.items.length) return false;
    const items = result.items.map((item) => ({
      type: "video",
      videoId: item.videoId,
      title: item.title,
      thumbnails: [{ url: item.thumbnail }],
      channelName: item.author,
      channelId: item.channelId,
      channelIcons: [],
      duration: formatDuration(item.duration),
      viewCounts: item.views != null
        ? { raw: String(item.views), short: `${Number(item.views).toLocaleString("ja-JP")} 回視聴`, full: `${Number(item.views).toLocaleString("ja-JP")} 回視聴` }
        : {},
      publishedTime: item.uploaded || "",
    }));
    const parsedData = { items, fallback: { source: result.source, log: result.log } };
    parsedData.img = res.locals.img;
    await hydrateImageFields(parsedData, encodeImage, { img: res.locals.img, signal: res.locals.requestSignal });
    res.status(200).json(parsedData);
    return true;
  } catch {
    return false;
  }
}

const app = express.Router();
const encodeImage = createImageEncoder();


const apiResponseCache = createApiResponseCache();
app.use("/api/search", apiResponseCache);


// ==========================================
// API エンドポイント
// ==========================================
app.get(["/api/search", "/api/search/:q"], imageModeMiddleware, withRequestLimits(async (req, res) => {
  const signal = res.locals.requestSignal;
  try {
    const q = req.query.q || req.params.q;
    res.locals.searchQuery = q;
    const token = req.query.token;

    // YouTube直叩きが制限中なら 待たずに最初からはしご検索へ
    if (q && !token && youTubeDirectCoolingDown()) {
      if (await searchFallback(req, res, q)) return;
    }

    if (!q && !token) {
      return res.status(400).json({
        error: "Bad Request",
        message: "query parameter 'q' or 'token' is required",
      });
    }

    // 1. YouTube API Fetch
    const url = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
    const body = {
      context: {
        client: {
          hl: "ja",
          gl: "JP",
          clientName: "WEB",
          clientVersion: REQUEST_CLIENTS.search.clientVersion,
          platform: "DESKTOP",
          utcOffsetMinutes: 540,
        },
        user: { lockedSafetyMode: false },
        request: { useSsl: true },
      },
    };

    if (token) {
      body.continuation = token; // 2ページ目以降は単にトークンを渡すだけでOK
    } else {
      body.query = q;
    }

    const refererQuery = q ? encodeURIComponent(String(q)) : "";
    const referer = `https://www.youtube.com/results?search_query=${refererQuery}`;

    const raw = isRawResponseRequested(req.query.raw);
    const requestOptions = {
      method: "POST",
      headers: createSearchHeaders(referer),
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      transform: raw ? "json" : "search",
      service: "search",
    };
    const local = await fetch(url, requestOptions);
    const data = local.ok ? await local.json() : null;
    const response = { status: local.status, data: raw || !data ? data : extractYouTubeData(data) };

    if (response.status < 200 || response.status >= 300) {
      noteYouTubeDirectFailure();
      console.error(`YouTube API responded with status: ${response.status}`);
      if (await searchFallback(req, res, q)) return;
      return res.status(502).json({
        error: "Bad Gateway",
        message: "Failed to fetch data from upstream service.",
      });
    }

    const json = response.data;

    if (raw) {
      return res.status(200).json(json);
    }

    // 2. JSON Parse + Extract (1ページ目も2ページ目以降も共通でパースする)
    const parsedData = json;

    // Select one thumbnail before converting all thumbnails and icons to Base64.
    if (parsedData.items && parsedData.items.length > 0) {
      for (const item of parsedData.items) {
        if (Array.isArray(item.thumbnails) && item.thumbnails.length > 0) {
          const lastThumbnail = item.thumbnails[item.thumbnails.length - 1];

          if (lastThumbnail && lastThumbnail.url) {
            let imgUrl = lastThumbnail.url;
            if (imgUrl.startsWith("//")) {
              imgUrl = "https:" + imgUrl;
            }
            item.thumbnails = [{ ...lastThumbnail, url: imgUrl }];
          }
        }
      }
    }

    parsedData.img = res.locals.img;
    await hydrateImageFields(parsedData, encodeImage, { img: res.locals.img, signal });
    return res.status(200).json(parsedData);
  } catch (error) {
    if (res.destroyed || signal.aborted) return;
    if (await searchFallback(req, res, res.locals.searchQuery)) return;
    if (error.name === "TimeoutError") {
      return res.status(504).json({ error: "Upstream request timed out" });
    }
    console.error("Internal Server Error:", error);

    const errorResponse = { error: "Internal Server Error" };
    if (process.env.NODE_ENV === "development") {
      errorResponse.message = error.message;
    }

    return res.status(500).json(errorResponse);
  }
}, { maximumActive: 48, timeoutMs: 30000 }));
export default app;
