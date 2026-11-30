/*! 预取下一首：把两首歌之间的等待压到接近 0
 *
 *  原来一首歌唱完 → APlayer 切歌 → 浏览器才去请求 /music-api/play?sid=下一首
 *  → 函数现取直链（冷启动实测 2.3 s，上游 GD Studio 单次 2.8–3.6 s）→ 才开始出声。
 *  这就是「两首歌之间等太久」的直接原因。
 *
 *  这里在**当前歌还在播的时候**就提前把下一首解析好、把音频字节拉进浏览器缓存：
 *   1) 进度进入最后 30 秒（短歌按 40%）就预热，用户几乎感觉不到；
 *   2) 预热分两步：先打一次 /music-api/play?sid=X 让 302 进 HTTP 缓存，
 *      再用一个隐藏 <audio preload="auto"> 拉音频头，让 CDN 的字节进磁盘缓存；
 *   3) 切歌瞬间 APlayer 设 src 时，302 和音频都已在缓存里，几乎立即出声。
 *
 *  另外给 APK 后台加一层保险：后台 JS 定时器会被节流，所以这里不依赖长 setTimeout，
 *  `ended` 一到就立刻切（见 music-auto-next.js），预取只是把网络时间提前挪走。
 */
(function () {
  "use strict";

  var WARM_LEAD = 30;      // 距结束多少秒再补一次预热（兜底）
  var WARM_LEAD_SHORT = 0.4; // 短歌按比例
  var warmedFor = -1;      // 已经预热过「哪一首的下一首」
  var warmEl = null;
  var warmTimer = null;

  function getAp() {
    var host = document.querySelector("#anMusic-page meting-js");
    if (host && host.aplayer) return host.aplayer;
    if (window.aplayers && window.aplayers.length) return window.aplayers[0];
    return null;
  }

  function nextIdx(ap) {
    var n = (ap.list.audios || []).length;
    if (!n) return -1;
    var o = ap.options || {};
    if (o.loop === "one") return ap.list.index; // 单曲循环：预热自己
    if (o.order === "random") {
      var ro = ap.randomOrder || [];
      var i = ro.indexOf(ap.list.index);
      if (i >= 0 && ro.length === n) return ro[(i + 1) % ro.length];
      return Math.floor(Math.random() * n);
    }
    return (ap.list.index + 1) % n;
  }

  function playUrl(item) {
    if (!item || !item.url) return null;
    // 去掉已有的 _r 参数，避免缓存被随机串打散
    return item.url.replace(/([?&])_r=\d+(&|$)/, function (m, a, b) {
      return b === "&" ? a : "";
    });
  }

  function cleanup() {
    clearTimeout(warmTimer);
    warmTimer = null;
    if (warmEl) {
      try {
        warmEl.pause();
        warmEl.removeAttribute("src");
        warmEl.load();
      } catch (e) {}
      warmEl = null;
    }
  }

  /* 预热一首：只请求服务端的 /play?type=warm 端点
   *
   *  踩过的两个坑，都别碰：
   *  1) `new Audio()` + preload="auto" → 整首 7MB 全下，抢当前歌曲的带宽，
   *     当前歌反而卡在 readyState 0；
   *  2) 在浏览器里请求 /play?sid=X 并跟随跳转、或带 Range 去拉音频 → 那份
   *     （可能是 206 残缺的）响应会以 mp3 真实 URL 为键进入 HTTP 缓存，
   *     之后 <audio> 走同一条链取到残缺响应，readyState 永远停在 0，歌不响。
   *
   *  正确做法：只打 /play?sid=X&type=warm，响应是一个小 JSON，服务端在内部
   *  把直链解析好写进边缘缓存。客户端全程不接触音频 URL，绝不污染音频缓存。
   *  真正切歌时 /play?sid=X 直接命中边缘缓存，省掉 0.4–2.3 秒取链时间。
   */
  function warm(idx) {
    var ap = getAp();
    if (!ap || !ap.list || !ap.list.audios) return;
    var item = ap.list.audios[idx];
    if (!item || !item.url) return;
    var sid = (item.url.match(/[?&]sid=(\d+)/) || [])[1];
    if (!sid) return;

    cleanup();

    var base = item.url.split("?")[0];
    try {
      fetch(base + "?sid=" + sid + "&type=warm", {
        credentials: "omit",
        cache: "no-store",
      }).catch(function () {});
    } catch (e) {}
  }

  function maybeWarm() {
    var ap = getAp();
    if (!ap || !ap.audio || !ap.list) return;
    var au = ap.audio;
    if (au.paused) return;

    var cur = ap.list.index;
    if (warmedFor === cur) return; // 这一首的下一首已经预热过

    var d = au.duration;
    /* 后台（尤其 APK 切到后台/锁屏）timeupdate 会被节流到几十秒一次，甚至完全停掉，
       靠「离结尾还有 30 秒」来触发根本等不到。所以改成**一开播就预热下一首**：
       网络和内存的代价很小（只拉音频头几 MB），换来的是后台连续播放不卡顿。 */
    if (!d || !isFinite(d)) {
      // 时长还没读到，也照样先预热（切歌时 APlayer 会重新设 src，命中缓存即可）
      warmedFor = cur;
      warm(nextIdx(ap));
      return;
    }

    var left = d - (au.currentTime || 0);
    var lead = Math.max(WARM_LEAD, d * WARM_LEAD_SHORT);
    // 刚开播就预热；接近结尾时若还没预热过也会补上
    if (left > lead && (au.currentTime || 0) > 5) return;

    warmedFor = cur;
    warm(nextIdx(ap));
  }

  function bind() {
    var ap = getAp();
    if (!ap || !ap.audio || ap.__mmPrefetch) return;
    ap.__mmPrefetch = true;
    var au = ap.audio;

    // timeupdate 在后台会被节流，但每 250ms 一次足够；不用长定时器
    au.addEventListener("timeupdate", maybeWarm);
    au.addEventListener("play", function () {
      // 刚开播时如果已经是尾巴（用户拖到末尾），也立刻预热
      setTimeout(maybeWarm, 300);
    });
    au.addEventListener("ended", function () {
      warmedFor = -1;
      cleanup();
    });

    try {
      ap.on("listswitch", function () {
        warmedFor = -1;
        cleanup();
        // 新歌开始后，如果离结尾很近（短歌）也补一次
        setTimeout(maybeWarm, 800);
      });
    } catch (e) {}

    // 回到前台：后台可能整段被冻结，补一次判断
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") setTimeout(maybeWarm, 500);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind, false);
  } else {
    bind();
  }
  setInterval(bind, 2000);

  window.__mmPrefetchNext = function () {
    var ap = getAp();
    if (!ap) return false;
    warm(nextIdx(ap));
    return true;
  };
})();
