import express from "express";
import { fetchInstances, ladderShorts, ladderStream } from "./instances.js";

const router = express.Router();
const VIDEO_ID = /^[\w-]{11}$/;

// 公開インスタンス一覧 (自動取得の結果と取得元ログ)
router.get("/instances", async (req, res) => {
  try {
    const data = await fetchInstances({ force: req.query.refresh === "1" });
    res.json({
      fetchedAt: new Date(data.at).toISOString(),
      piped: data.piped,
      invidious: data.invidious,
      sources: data.sources,
    });
  } catch (error) {
    res.status(502).json({ error: "インスタンス一覧を取得できませんでした", detail: String(error?.message || error) });
  }
});

// はしご再生用ストリーム取得。失敗しても log に全試行の理由が入る。
router.get("/stream/:videoId", async (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID.test(videoId)) {
    return res.status(400).json({ ok: false, reason: "動画IDの形式が不正です", log: [] });
  }
  const kind = ["piped", "invidious", "auto"].includes(req.query.kind) ? req.query.kind : "auto";
  const skip = String(req.query.skip || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 30);
  try {
    const result = await ladderStream(videoId, { kind, skip });
    // 失敗時も 200 で log を返す。クライアントが理由を表示して次のはしごを決める。
    res.json({ videoId, kind, ...result });
  } catch (error) {
    res.status(502).json({
      ok: false,
      videoId,
      reason: `はしご処理自体が失敗: ${String(error?.message || error)}`,
      log: [],
    });
  }
});

// ショート動画フィード (Piped / Invidious 検索をはしご)
router.get("/shorts", async (req, res) => {
  const q = String(req.query.q || "#shorts").slice(0, 100);
  try {
    const result = await ladderShorts(q);
    res.json({ query: q, ...result });
  } catch (error) {
    res.status(502).json({
      ok: false,
      items: [],
      reason: `ショート取得処理自体が失敗: ${String(error?.message || error)}`,
      log: [],
    });
  }
});

export default router;
