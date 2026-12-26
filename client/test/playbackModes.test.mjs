import assert from "node:assert/strict";
import test from "node:test";
import {
  PLAYBACK_MODES,
  getPlaybackMode,
  isTurboMode,
  playbackModeLabel,
} from "../src/config/playbackModes.js";
import { createPlaybackLog, describeMediaError } from "../src/services/playbackLog.js";

test("playback modes include legacy, ladder and experimental modes", () => {
  const ids = PLAYBACK_MODES.map((m) => m.id);
  for (const id of ["1", "2", "turbo-auto", "piped", "invidious", "hls", "audio", "lite", "max", "nocookie", "embed-fallback"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(isTurboMode("piped"), true);
  assert.equal(isTurboMode("1"), false);
  assert.equal(getPlaybackMode("hls").experimental, true);
  assert.match(playbackModeLabel("hls"), /実験/);
});

test("playback log ingests ladder attempts with reasons", () => {
  const log = createPlaybackLog();
  log.ingestAttempts([
    { kind: "piped", instance: "https://dead.example", ok: false, status: 521, ms: 120, reason: "オリジン到達不可" },
    { kind: "invidious", instance: "https://inv.example", ok: true, status: 200, ms: 300, reason: "取得成功" },
  ]);
  assert.equal(log.entries.length, 2);
  assert.equal(log.entries[0].level, "warn");
  assert.match(log.toText(), /dead\.example/);
  assert.match(log.toText(), /取得成功/);
});

test("describeMediaError explains codes in Japanese", () => {
  assert.match(describeMediaError({ error: { code: 2 } }), /ネットワーク/);
  assert.match(describeMediaError({ error: { code: 4 } }), /サポート/);
  assert.match(describeMediaError(null), /不明/);
});

import { normalizePipedClient, normalizeInvidiousClient } from "../src/services/clientLadder.js";

test("client ladder normalizers work for direct browser fetch", () => {
  const piped = normalizePipedClient(
    { videoStreams: [{ url: "https://v/360", quality: "360p", videoOnly: false, mimeType: "video/mp4" }], audioStreams: [] },
    "https://api.piped.private.coffee",
  );
  assert.equal(piped.muxed[0].height, 360);
  const inv = normalizeInvidiousClient(
    { formatStreams: [{ url: "https://v/720", qualityLabel: "720p", type: "video/mp4" }] },
    "https://yt.chocolatemoo53.com",
  );
  assert.equal(inv.muxed[0].height, 720);
  assert.equal(normalizePipedClient({ error: "x" }, "y"), null);
});
