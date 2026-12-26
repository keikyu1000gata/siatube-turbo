// 再生ログ: 「なぜ再生できないのか」を画面で追えるようにする小さな記録係。
// サーバーのはしご試行ログ、ブラウザ側のメディアエラー、停滞検知をここに集める。

const MAX_ENTRIES = 200;

export function createPlaybackLog() {
  const entries = [];
  const listeners = new Set();

  function push(entry) {
    const item = {
      at: new Date(),
      level: entry.level || "info", // info | ok | warn | error
      source: entry.source || "",
      message: String(entry.message || ""),
      detail: entry.detail ? String(entry.detail) : "",
    };
    entries.push(item);
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    // コンソールにも残す (開発者ツールで追えるように)
    const line = `[再生ログ] ${item.source ? item.source + ": " : ""}${item.message}${item.detail ? " / " + item.detail : ""}`;
    if (item.level === "error") console.error(line);
    else if (item.level === "warn") console.warn(line);
    else console.log(line);
    for (const fn of listeners) {
      try { fn(item, entries); } catch {}
    }
    return item;
  }

  return {
    entries,
    push,
    info: (source, message, detail) => push({ level: "info", source, message, detail }),
    ok: (source, message, detail) => push({ level: "ok", source, message, detail }),
    warn: (source, message, detail) => push({ level: "warn", source, message, detail }),
    error: (source, message, detail) => push({ level: "error", source, message, detail }),
    /** サーバーのはしご試行ログ (log配列) を取り込む */
    ingestAttempts(attempts) {
      for (const a of attempts || []) {
        push({
          level: a.ok ? "ok" : "warn",
          source: `${a.kind} ${hostOf(a.instance)}`,
          message: a.reason || (a.ok ? "取得成功" : "失敗"),
          detail: [a.status ? `HTTP ${a.status}` : "", a.ms != null ? `${a.ms}ms` : "", a.detail || ""]
            .filter(Boolean)
            .join(" / "),
        });
      }
    },
    clear() {
      entries.length = 0;
      for (const fn of listeners) {
        try { fn(null, entries); } catch {}
      }
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    toText() {
      return entries
        .map((e) => {
          const time = e.at.toLocaleTimeString("ja-JP", { hour12: false });
          return `${time} [${e.level}] ${e.source ? e.source + ": " : ""}${e.message}${e.detail ? " / " + e.detail : ""}`;
        })
        .join("\n");
    },
  };
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url || "");
  }
}

/** <video>/<audio> の MediaError を日本語の理由に変換する */
export function describeMediaError(media) {
  const err = media?.error;
  if (!err) return "メディアエラー詳細不明";
  switch (err.code) {
    case 1: // MEDIA_ERR_ABORTED
      return "再生が中断されました (読み込み中止)";
    case 2: // MEDIA_ERR_NETWORK
      return "ネットワークエラー (ストリームURLに到達できない、期限切れ、またはCORS/遮断)";
    case 3: // MEDIA_ERR_DECODE
      return "デコードエラー (ブラウザがこのコーデックを再生できない可能性)";
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return "形式がサポートされていません (URL期限切れ、403、または未対応コーデック)";
    default:
      return `メディアエラー code=${err.code}${err.message ? ": " + err.message : ""}`;
  }
}

export function describeNetworkState(media) {
  if (!media) return "";
  const states = ["空", "アイドル", "読み込み中", "ソースなし"];
  const ready = ["データなし", "メタデータのみ", "現在フレーム可", "将来分まで可", "十分に可"];
  return `networkState=${states[media.networkState] ?? media.networkState}, readyState=${ready[media.readyState] ?? media.readyState}`;
}
