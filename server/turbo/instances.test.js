import assert from "node:assert/strict";
import test from "node:test";
import {
  _resetTurboStateForTests,
  classifyHttpFailure,
  ladderShorts,
  ladderStream,
  normalizeInvidious,
  normalizePiped,
  parseInvidiousInstances,
  parsePipedDocsMarkdown,
  parsePipedInstances,
} from "./instances.js";

test("parsePipedInstances extracts api_url origins", () => {
  assert.deepEqual(
    parsePipedInstances([
      { name: "a", api_url: "https://pipedapi.example.com/" },
      { name: "b", api_url: "http://insecure.example.com" },
      { name: "c" },
    ]),
    ["https://pipedapi.example.com"],
  );
});

test("parsePipedDocsMarkdown picks API urls only", () => {
  const md = "| x | https://pipedapi.foo.example | y | https://piped.foo.example | https://api.piped.bar.example |";
  assert.deepEqual(parsePipedDocsMarkdown(md), [
    "https://pipedapi.foo.example",
    "https://api.piped.bar.example",
  ]);
});

test("parseInvidiousInstances prefers api+cors and drops onion", () => {
  const list = parseInvidiousInstances([
    ["a.example", { type: "https", uri: "https://a.example", api: false, cors: false }],
    ["b.example", { type: "https", uri: "https://b.example", api: true, cors: true }],
    ["c.onion", { type: "onion", uri: "http://c.onion", api: true, cors: true }],
  ]);
  assert.deepEqual(list, ["https://b.example", "https://a.example"]);
});

test("normalizePiped splits muxed/video/audio and sorts", () => {
  const s = normalizePiped(
    {
      title: "t",
      videoStreams: [
        { url: "https://v/360", quality: "360p", videoOnly: false },
        { url: "https://v/1080", quality: "1080p", videoOnly: true },
        { url: "https://v/720", quality: "720p", videoOnly: true },
      ],
      audioStreams: [{ url: "https://a/1", bitrate: 64000 }],
      hls: "https://hls.example/x.m3u8",
    },
    "https://pipedapi.example.com",
  );
  assert.equal(s.muxed.length, 1);
  assert.deepEqual(s.video.map((v) => v.height), [1080, 720]);
  assert.equal(s.hls, "https://hls.example/x.m3u8");
  assert.equal(normalizePiped({ error: "nope" }, "x"), null);
  assert.equal(normalizePiped({ videoStreams: [] }, "x"), null);
});

test("normalizeInvidious splits formatStreams/adaptiveFormats", () => {
  const s = normalizeInvidious(
    {
      title: "t",
      formatStreams: [{ url: "https://v/360", qualityLabel: "360p", type: "video/mp4" }],
      adaptiveFormats: [
        { url: "https://v/720", qualityLabel: "720p", type: "video/webm" },
        { url: "https://a/1", type: "audio/mp4", bitrate: "128000" },
      ],
    },
    "https://inv.example.com",
  );
  assert.equal(s.muxed[0].height, 360);
  assert.equal(s.video[0].height, 720);
  assert.equal(s.audio[0].bitrate, 128000);
});

test("classifyHttpFailure explains common statuses in Japanese", () => {
  assert.match(classifyHttpFailure(403), /403/);
  assert.match(classifyHttpFailure(429), /レート制限/);
  assert.match(classifyHttpFailure(521), /オリジン到達不可/);
});

function fakeFetch(routes) {
  return async (url) => {
    const route = routes.find(([prefix]) => String(url).startsWith(prefix));
    if (!route) throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const [, status, body] = route;
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
}

test("ladderStream climbs past failures and logs every reason", async () => {
  _resetTurboStateForTests();
  const fetchImpl = fakeFetch([
    ["https://dead.example", 521, ""],
    ["https://blocked.example", 403, JSON.stringify({ error: "Sign in to confirm you're not a bot" })],
    [
      "https://good.example",
      200,
      JSON.stringify({ title: "ok", videoStreams: [{ url: "https://v/360", quality: "360p", videoOnly: false }], audioStreams: [] }),
    ],
  ]);
  const result = await ladderStream("dQw4w9WgXcQ", {
    kind: "piped",
    fetchImpl,
    instances: { piped: ["https://dead.example", "https://blocked.example", "https://good.example"], invidious: [] },
    batchSize: 1,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stream.instance, "https://good.example");
  assert.equal(result.log.length, 3);
  assert.match(result.log[0].reason, /オリジン到達不可/);
  assert.match(result.log[1].reason, /403/);
  assert.equal(result.log[2].ok, true);
});

test("ladderStream auto falls through piped to invidious", async () => {
  _resetTurboStateForTests();
  const fetchImpl = fakeFetch([
    ["https://piped.example", 500, "boom"],
    [
      "https://inv.example",
      200,
      JSON.stringify({ title: "ok", formatStreams: [{ url: "https://v/360", qualityLabel: "360p", type: "video/mp4" }] }),
    ],
  ]);
  const result = await ladderStream("dQw4w9WgXcQ", {
    kind: "auto",
    fetchImpl,
    instances: { piped: ["https://piped.example"], invidious: ["https://inv.example"] },
    batchSize: 1,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stream.kind, "invidious");
});

test("ladderStream reports total failure with reasons", async () => {
  _resetTurboStateForTests();
  const result = await ladderStream("dQw4w9WgXcQ", {
    kind: "auto",
    fetchImpl: fakeFetch([]),
    instances: { piped: ["https://gone.example"], invidious: [] },
    batchSize: 1,
  });
  assert.equal(result.ok, false);
  assert.match(result.log[0].reason, /DNS/);
  assert.match(result.reason, /1件/);
});

test("ladderShorts returns short items only", async () => {
  _resetTurboStateForTests();
  const fetchImpl = fakeFetch([
    [
      "https://piped.example",
      200,
      JSON.stringify({
        items: [
          { url: "/watch?v=abcdefghijk", title: "short", duration: 30 },
          { url: "/watch?v=12345678901", title: "long", duration: 900 },
        ],
      }),
    ],
  ]);
  const result = await ladderShorts("#shorts", {
    fetchImpl,
    instances: { piped: ["https://piped.example"], invidious: [] },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.items.map((i) => i.videoId), ["abcdefghijk"]);
});
