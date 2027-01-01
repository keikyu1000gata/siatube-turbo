// しあtube Turbo の再生モード一覧。
// "1" (通常/埋め込み) と "2" (タイプ2/yt-dlp) は元版互換のID。
// それ以外は Turbo で追加したモードで TurboPlayer が担当する。

export const PLAYBACK_MODES = [
  {
    id: "turbo-auto",
    label: "Turbo自動はしご",
    description: "Piped公開インスタンスを次々試し だめならInvidiousへ。失敗理由はログに残ります",
    experimental: false,
    turbo: true,
    kind: "auto",
  },
  {
    id: "1",
    label: "通常（YouTube埋め込み）",
    description: "元版の通常再生。安定しているが埋め込み禁止動画は再生できません",
    experimental: false,
    turbo: false,
  },
  {
    id: "2",
    label: "タイプ2（yt-dlpストリーム）",
    description: "元版のタイプ2。サーバーでyt-dlpを実行してストリームURLを取得します",
    experimental: false,
    turbo: false,
  },
  {
    id: "piped",
    label: "Pipedはしご",
    description: "Piped公開インスタンスだけを自動取得してはしごします",
    experimental: false,
    turbo: true,
    kind: "piped",
  },
  {
    id: "invidious",
    label: "Invidiousはしご",
    description: "Invidious公開インスタンスだけを自動取得してはしごします",
    experimental: false,
    turbo: true,
    kind: "invidious",
  },
  {
    id: "hls",
    label: "HLS直接再生",
    description: "インスタンスが返すHLS (m3u8) をhls.jsで再生。ライブ配信向け",
    experimental: true,
    turbo: true,
    kind: "auto",
    prefer: "hls",
  },
  {
    id: "audio",
    label: "音声のみ",
    description: "音声ストリームだけ再生。通信量を大幅に節約できます",
    experimental: false,
    turbo: true,
    kind: "auto",
    prefer: "audio",
  },
  {
    id: "lite",
    label: "軽量360p",
    description: "音声込みの低画質ストリームだけを使う軽量モード",
    experimental: false,
    turbo: true,
    kind: "auto",
    prefer: "lite",
  },
  {
    id: "max",
    label: "最高画質（映像+音声同期）",
    description: "最高画質の映像と音声を別々に取得して同期再生します",
    experimental: true,
    turbo: true,
    kind: "auto",
    prefer: "max",
  },
  {
    id: "nocookie",
    label: "nocookie埋め込み",
    description: "youtube-nocookie.com の埋め込みで再生します",
    experimental: false,
    turbo: true,
    kind: "embed-nocookie",
  },
  {
    id: "embed-fallback",
    label: "はしご→埋め込みフォールバック",
    description: "まずPiped/Invidiousをはしごし 全滅したら埋め込みに切り替えます",
    experimental: true,
    turbo: true,
    kind: "auto",
    fallbackEmbed: true,
  },
];

export const PLAYBACK_MODE_IDS = new Set(PLAYBACK_MODES.map((m) => m.id));

export function getPlaybackMode(id) {
  return PLAYBACK_MODES.find((m) => m.id === String(id)) || null;
}

export function isTurboMode(id) {
  return !!getPlaybackMode(id)?.turbo;
}

export function playbackModeLabel(id) {
  const mode = getPlaybackMode(id);
  if (!mode) return "再生モード";
  return mode.experimental ? `${mode.label}（実験）` : mode.label;
}
