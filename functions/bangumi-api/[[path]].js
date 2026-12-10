/**
 * 追番页「立即更新」Pages Function
 *
 *   POST /bangumi-api/refresh              → 触发 refresh-bangumi.yml，返回 run_id
 *   GET  /bangumi-api/status?run_id=<id>   → 查 Actions run 状态（不传 run_id 则查最新一次）
 *
 * 需要 Cloudflare Pages 环境变量 GITHUB_TOKEN（Settings → Environment variables）。
 * token 只在自己的 Worker 运行环境里用，不会下发到浏览器。
 */

const REPO = "laosiaa/laosiaa.github.io";
const WORKFLOW = "refresh-bangumi.yml";
const API = "https://api.github.com";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });
}

function ghHeaders(token) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": "hermes-bangumi-refresh",
    "content-type": "application/json",
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/bangumi-api\/?/, "").replace(/\/$/, "");

  if (path === "refresh" && request.method === "POST") return handleRefresh(env);
  if (path === "status" && request.method === "GET") return handleStatus(env, url.searchParams.get("run_id"));
  return json({ error: "not found", path }, 404);
}

async function handleRefresh(env) {
  const token = env.GITHUB_TOKEN;
  if (!token) return json({ error: "GITHUB_TOKEN not configured in Pages environment" }, 500);

  const dispatch = await fetch(
    `${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
    { method: "POST", headers: ghHeaders(token), body: JSON.stringify({ ref: "main" }) }
  );
  if (dispatch.status >= 300) {
    return json({ error: "workflow_dispatch failed", http: dispatch.status }, 502);
  }

  // dispatch 返回 204，稍等后查最新一次 workflow_dispatch run
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    const runsResp = await fetch(
      `${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=1&event=workflow_dispatch`,
      { headers: ghHeaders(token) }
    );
    if (!runsResp.ok) continue;
    const data = await runsResp.json();
    const run = (data.workflow_runs || [])[0];
    if (run && run.status !== "queued") {
      return json({ ok: true, run_id: run.id, run_number: run.run_number, status: run.status });
    }
    if (run) return json({ ok: true, run_id: run.id, run_number: run.run_number, status: run.status });
  }
  return json({ ok: true, run_id: null, status: "unknown" });
}

async function handleStatus(env, runId) {
  const token = env.GITHUB_TOKEN;
  if (!token) return json({ error: "GITHUB_TOKEN not configured in Pages environment" }, 500);

  let url;
  if (runId) url = `${API}/repos/${REPO}/actions/runs/${runId}`;
  else url = `${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=1&event=workflow_dispatch`;

  const r = await fetch(url, { headers: ghHeaders(token) });
  if (!r.ok) return json({ error: "status query failed", http: r.status }, 502);
  const data = await r.json();
  const run = runId ? data : (data.workflow_runs || [])[0];
  if (!run) return json({ status: "none" });
  return json({
    status: run.status,
    conclusion: run.conclusion,
    run_number: run.run_number,
    updated_at: run.updated_at,
  });
}
