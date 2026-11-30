/**
 * 音频地址解析器（Cloudflare Pages Function 版）
 *
 * 为什么要有这个：原来的解析器部署在 *.workers.dev 上，那个域名在国内基本被墙，
 * 不加代理时播放器拿不到音频地址 —— 但博客本身（blog.521251.xyz，Cloudflare Pages）
 * 国内是能直连的。所以把同一套逻辑放进 Pages Function，跟着站点一起发布：
 *
 *   GET https://blog.521251.xyz/music-api/play?sid=<歌曲id>          → 302 到音频直链
 *   GET https://blog.521251.xyz/music-api/play?sid=<id>&type=lyric  → 返回 LRC 文本
 *   GET https://blog.521251.xyz/music-api/play?sid=<id>&type=pic    → 302 到封面图
 *   GET https://blog.521251.xyz/music-api/health                    → 健康检查
 *
 * NetEase 免费接口对 VIP/版权曲只给 30 秒试听，GD Studio 的接口能拿整首，
 * 但它给的是带时间戳、几十分钟就过期的直链，所以每次播放都现取一次。
 */

const GD = "https://music-api.gdstudio.xyz/api.php";
// 备用「取链」服务：GD Studio 从 Cloudflare 出口会间歇性 520，需要有降级方案
const MIRRORS = ["https://api.qijieya.cn/meting/", "https://api.injahow.cn/meting/"];
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0 Safari/537.36";
const hdrs = { "User-Agent": UA, Referer: "https://music.gdstudio.xyz/" };

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,HEAD,OPTIONS",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS,
    },
  });
}

/** 带超时的 fetch：上游卡住时不拖累整条链路 */
function tfetch(url, opts = {}, ms = 3500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  return fetch(url, { ...opts, signal: ac.signal }).finally(() => clearTimeout(t));
}

/** 多个 promise 谁先成功用谁，全失败才 reject（比串行快一个数量级） */
function race(promises) {
  return new Promise((resolve, reject) => {
    let left = promises.length;
    if (!left) return reject(new Error("empty"));
    promises.forEach((p) =>
      Promise.resolve(p).then(resolve, () => {
        if (--left === 0) reject(new Error("all failed"));
      })
    );
  });
}

async function resolveNetease(sid, brList) {
  // 各码率并行竞速：先拿到有效直链的胜出，不再一个个串行试
  const tries = brList.map(async (br) => {
    const r = await tfetch(
      `${GD}?types=url&source=netease&id=${encodeURIComponent(sid)}&br=${br}`,
      { headers: hdrs, cf: { cacheTtl: 0 } },
      3500
    );
    if (!r.ok) throw new Error("gd " + r.status);
    const j = await r.json();
    const url = Array.isArray(j.url) ? j.url[0] : j.url;
    if (!url) throw new Error("gd empty");
    return { url, br: j.br || br, size: j.size || 0, provider: "gdstudio" };
  });
  try {
    return await race(tries);
  } catch (e) {
    return null;
  }
}

/** 取一个 3xx 的 Location（不跟随），失败返回 null */
async function locationOf(url) {
  try {
    const r = await fetch(url, { headers: hdrs, redirect: "manual", cf: { cacheTtl: 0 } });
    const loc = r.headers.get("location");
    if (loc && /^https?:/i.test(loc)) return loc;
  } catch (e) {
    /* ignore */
  }
  return null;
}

/** HEAD 一下真实音频，判断是不是 30 秒试听（试听约 480KB，整首通常 >1MB） */
async function looksLikeFullTrack(url) {
  try {
    const r = await fetch(url, { method: "HEAD", headers: hdrs, cf: { cacheTtl: 0 } });
    const len = parseInt(r.headers.get("content-length") || "0", 10);
    if (!len) return true; // 拿不到长度就不下结论
    return len > 700000;
  } catch (e) {
    return true;
  }
}

async function fromMirrors(sid, allowTrial) {
  // 两个镜像并行打，谁先给出整首用谁；都不行时留一个试听兜底
  const tries = MIRRORS.map(async (base) => {
    const loc = await locationOf(`${base}?type=url&id=${encodeURIComponent(sid)}`);
    if (!loc) throw new Error("no loc");
    const full = await looksLikeFullTrack(loc);
    return { url: loc, provider: new URL(base).hostname, trial: !full };
  });
  const results = await Promise.allSettled(tries);
  const ok = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  const full = ok.find((r) => !r.trial);
  if (full) return full;
  return allowTrial && ok.length ? ok[0] : null;
}

/** 多上游降级：GD Studio → 镜像站（整首）→ 镜像站（试听兜底） */
async function resolveAudio(sid, brList) {
  const gd = await resolveNetease(sid, brList);
  if (gd) return gd;
  const full = await fromMirrors(sid, false);
  if (full) return full;
  return await fromMirrors(sid, true);
}

async function resolveLyric(sid) {
  try {
    const r = await fetch(`${GD}?types=lyric&source=netease&id=${encodeURIComponent(sid)}`, {
      headers: hdrs,
      cf: { cacheTtl: 0 },
    });
    if (r.ok) {
      const j = await r.json();
      const lrc = Array.isArray(j.lyric) ? j.lyric[0] : j.lyric || j.lrc;
      if (lrc) return lrc;
    }
  } catch (e) {
    /* 走镜像 */
  }
  for (const base of MIRRORS) {
    try {
      const r = await fetch(`${base}?type=lrc&id=${encodeURIComponent(sid)}`, {
        headers: hdrs,
        cf: { cacheTtl: 0 },
      });
      if (!r.ok) continue;
      const t = await r.text();
      if (t && t.includes("[") && t.length > 30) return t;
    } catch (e) {
      /* next */
    }
  }
  return null;
}

async function resolvePic(sid) {
  try {
    const r = await fetch(`${GD}?types=pic&source=netease&id=${encodeURIComponent(sid)}`, {
      headers: hdrs,
      cf: { cacheTtl: 0 },
    });
    if (r.ok) {
      const j = await r.json();
      const pic = Array.isArray(j.url) ? j.url[0] : j.url;
      if (pic) return pic;
    }
  } catch (e) {
    /* 走镜像 */
  }
  for (const base of MIRRORS) {
    const loc = await locationOf(`${base}?type=pic&id=${encodeURIComponent(sid)}`);
    if (loc) return loc;
  }
  return null;
}

/* ---------- 曲目资料（歌手 / 专辑 / 发行时间 / 专辑内曲目） ---------- */
const NE = "https://music.163.com";

function neHeaders() {
  return { "User-Agent": UA, Referer: "https://music.163.com/", Cookie: "appver=2.0.2" };
}

async function neJson(url) {
  try {
    const r = await fetch(url, { headers: neHeaders(), cf: { cacheTtl: 3600 } });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  }
}

async function songInfo(sid) {
  const detail = await neJson(`${NE}/api/song/detail/?id=${sid}&ids=%5B${sid}%5D`);
  const song = detail && detail.songs && detail.songs[0];
  if (!song) return null;

  const album = song.album || {};
  const artists = (song.artists || []).map((a) => ({ id: a.id, name: a.name }));

  let artistInfo = null;
  if (artists[0]) {
    const ar = await neJson(`${NE}/api/artist/${artists[0].id}`);
    const a = ar && ar.artist;
    if (a) {
      artistInfo = {
        id: a.id,
        name: a.name,
        alias: a.alias || [],
        picUrl: a.picUrl || a.img1v1Url || "",
        briefDesc: a.briefDesc || "",
        albumSize: a.albumSize || 0,
        musicSize: a.musicSize || 0,
      };
    }
  }

  let albumSongs = [];
  let albumExtra = {};
  if (album.id) {
    const al = await neJson(`${NE}/api/v1/album/${album.id}`);
    if (al) {
      albumExtra = al.album || {};
      albumSongs = (al.songs || []).map((s) => ({
        id: s.id,
        name: s.name,
        artist: ((s.ar || [])[0] || {}).name || "",
        no: s.no || 0,
        duration: s.dt || 0,
      }));
    }
  }

  return {
    ok: true,
    song: { id: song.id, name: song.name, alias: song.alias || [], duration: song.duration || 0 },
    artists: artists.map((a) => (artistInfo && a.id === artistInfo.id ? { ...a, ...artistInfo } : a)),
    album: {
      id: album.id || 0,
      name: album.name || "",
      picUrl: album.picUrl || "",
      publishTime: album.publishTime || albumExtra.publishTime || 0,
      company: album.company || albumExtra.company || "",
      description: album.description || albumExtra.description || "",
      size: album.size || albumSongs.length,
      songs: albumSongs,
    },
  };
}

async function handle(request) {
  const u = new URL(request.url);
  // 兼容 /music-api/play 与 /music/api/play 两种前缀
  const path = u.pathname.replace(/^\/(music-api|music\/api)(?=\/|$)/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (path === "/play" || path === "/url") {
    const sid = (u.searchParams.get("sid") || u.searchParams.get("id") || "").trim();
    if (!sid || !/^\d+$/.test(sid)) return json({ ok: false, error: "need numeric sid" }, 400);

    const kind = (u.searchParams.get("type") || "url").toLowerCase();

    /* 下载：把音频流原样转发出去，带 Content-Disposition 触发「另存为」 */
    if (u.searchParams.get("download")) {
      const dbr = u.searchParams.get("br");
      const dbrList = dbr ? [dbr, "320", "192", "128"] : ["320", "192", "128"];
      const got = await resolveAudio(sid, [...new Set(dbrList)]);
      if (!got) return json({ ok: false, error: "unavailable", sid }, 404);
      const r = await fetch(got.url, { headers: hdrs, cf: { cacheTtl: 0 } });
      if (!r.ok || !r.body) return json({ ok: false, error: "fetch-failed", status: r.status, sid }, 502);
      const raw = (u.searchParams.get("name") || sid).replace(/[\\/:*?"<>|\r\n]/g, "_");
      return new Response(r.body, {
        status: 200,
        headers: {
          "content-type": r.headers.get("content-type") || "audio/mpeg",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(raw)}.mp3`,
          "cache-control": "no-store",
          ...CORS,
        },
      });
    }

    // 曲目资料：歌手 / 专辑 / 发行时间 / 专辑内曲目（国内直连，走本站域名）
    if (kind === "info") {
      const cacheKey = new Request(`https://blog.521251.xyz/music-api/_info?sid=${sid}`, { method: "GET" });
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const info = await songInfo(sid);
      if (!info) return json({ ok: false, error: "no info", sid }, 404);
      const res = new Response(JSON.stringify(info), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=86400",
          ...CORS,
        },
      });
      await cache.put(cacheKey, res.clone());
      return res;
    }

    if (kind === "pic") {
      const pic = await resolvePic(sid);
      if (!pic) return json({ ok: false, error: "no pic", sid }, 404);
      return new Response(null, {
        status: 302,
        headers: { location: pic, "cache-control": "public, max-age=86400", ...CORS },
      });
    }

    /* 预热端点：只把直链解析好塞进边缘缓存，**不返回 302**。
     *
     *  为什么需要单独一个端点：客户端如果在浏览器里预先请求 /play?sid=X 并跟随跳转
     *  （或者带 Range 去拉音频），那份（可能是 206 残缺的）响应会以 mp3 的真实 URL
     *  为键进入浏览器 HTTP 缓存，之后 <audio> 走同一条链取到残缺响应，readyState
     *  永远停在 0 —— 歌就不响了。这个端点由服务端内部完成解析，响应体是一个小 JSON，
     *  客户端拿到的永远不是音频，绝不会污染音频缓存。 */
    if (kind === "warm") {
      const cacheKey = new Request(`https://blog.521251.xyz/music-api/_resolved2?sid=${sid}`, {
        method: "GET",
      });
      const cache = caches.default;
      const hit = await cache.match(cacheKey);
      if (hit) {
        const loc = await hit.text();
        return json({ ok: loc !== "ERR", cached: true }, loc === "ERR" ? 404 : 200);
      }
      const got = await resolveAudio(sid, ["320", "192", "128"]);
      if (!got) {
        await cache.put(
          cacheKey,
          new Response("ERR", {
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=60" },
          })
        );
        return json({ ok: false, error: "unavailable", sid }, 404);
      }
      await cache.put(
        cacheKey,
        new Response(got.url, {
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=900" },
        })
      );
      return json({ ok: true, cached: false, provider: got.provider, trial: !!got.trial });
    }

    if (kind === "lyric" || kind === "lrc") {
      const lrc = await resolveLyric(sid);
      if (!lrc) return json({ ok: false, error: "no lyric", sid }, 404);
      return new Response(lrc, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=86400",
          ...CORS,
        },
      });
    }

    const br = u.searchParams.get("br");
    const brList = br ? [br, "320", "192", "128"] : ["320", "192", "128"];

    // 解析结果缓存 15 分钟：上游对同一出口 IP 有频率限制，重复播放/多人同时听时
    // 打满就会 404；缓存一下既快又稳。直链本身约 20 分钟过期，15 分钟是安全上限。
    const cacheKey = new Request(`https://blog.521251.xyz/music-api/_resolved2?sid=${sid}`, {
      method: "GET",
    });
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) {
      const loc = await hit.text();
      // "ERR" 是失败标记：同一首坏歌 60 秒内直接回 404，不再重跑整条上游链路
      if (loc === "ERR") return json({ ok: false, error: "unavailable", sid }, 404);
      if (loc) {
        return new Response(null, {
          status: 302,
          headers: { location: loc, "cache-control": "public, max-age=900", ...CORS },
        });
      }
    }

    const got = await resolveAudio(sid, [...new Set(brList)]);
    if (!got) {
      // 失败也缓存 60 秒：避免同一首坏歌被反复重试，每次都让用户等十几秒
      await cache.put(
        cacheKey,
        new Response("ERR", {
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=60" },
        })
      );
      return json({ ok: false, error: "unavailable", sid }, 404);
    }

    await cache.put(
      cacheKey,
      new Response(got.url, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "max-age=900" },
      })
    );

    return new Response(null, {
      status: 302,
      // 让浏览器自己也缓存 15 分钟：一首歌重复播放、来回切换时不再请求函数
      headers: { location: got.url, "cache-control": "public, max-age=900", ...CORS },
    });
  }

  if (path === "/" || path === "/health") {
    return json({
      ok: true,
      service: "meting-play (pages function)",
      usage: "/play?sid=<netease id>[&type=url|pic|lyric]",
    });
  }

  if (path === "/resolve") {
    const sid = u.searchParams.get("sid") || "";
    if (!/^\d+$/.test(sid)) return json({ ok: false, error: "need numeric sid" }, 400);
    const got = await resolveAudio(sid, ["320", "192", "128"]);
    return json(got ? { ok: true, ...got } : { ok: false, sid }, got ? 200 : 404);
  }

  // 诊断用：把上游的原始响应暴露出来，排查"整库 404"这类问题
  if (path === "/debug") {
    const sid = (u.searchParams.get("sid") || "190449").trim();
    const out = { sid, colo: request.cf && request.cf.colo, tries: [] };
    for (const [label, url] of [
      ["gdstudio", `${GD}?types=url&source=netease&id=${encodeURIComponent(sid)}&br=320`],
      ["injahow", `https://api.injahow.cn/meting/?type=url&id=${encodeURIComponent(sid)}`],
      ["qijieya", `https://api.qijieya.cn/meting/?type=url&id=${encodeURIComponent(sid)}`],
    ]) {
      try {
        const r = await fetch(url, {
          headers: { "User-Agent": UA, Referer: "https://music.gdstudio.xyz/" },
          cf: { cacheTtl: 0 },
          redirect: "manual",
        });
        let body = "";
        try {
          body = (await r.text()).slice(0, 200);
        } catch (e) {
          body = "(no text body)";
        }
        out.tries.push({
          label,
          status: r.status,
          ct: r.headers.get("content-type"),
          location: r.headers.get("location"),
          clen: r.headers.get("content-length"),
          body,
        });
      } catch (e) {
        out.tries.push({ label, error: String(e).slice(0, 160) });
      }
    }
    return json(out);
  }

  return json({ ok: false, error: "not found" }, 404);
}

export async function onRequest(context) {
  return handle(context.request);
}
