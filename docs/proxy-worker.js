// Cloudflare Worker 用の簡易プロキシ。無料枠で動く。
// デプロイ後 TURBO_PROXY_PREFIX に https://<worker名>.<サブドメイン>.workers.dev/?url= を設定する。
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const target = url.searchParams.get("url");
    if (!target) return new Response("url parameter required", { status: 400 });
    const res = await fetch(target, {
      headers: { "user-agent": "siatube-turbo-proxy", accept: "application/json" },
      redirect: "follow",
    });
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") || "application/json" },
    });
  },
};
