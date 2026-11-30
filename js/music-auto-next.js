/*! 播完自动接下一首：APlayer 的 ended→next 在后台/锁屏时偶尔不触发，这里兜一层 */
(function () {
  "use strict";

  var waiting = null; // { ap, idx }

  function getAp() {
    var host = document.querySelector("#anMusic-page meting-js");
    if (host && host.aplayer) return host.aplayer;
    if (window.aplayers && window.aplayers.length) return window.aplayers[0];
    return null;
  }

  function nextIdx(ap) {
    var n = (ap.list.audios || []).length;
    if (!n) return 0;
    var o = ap.options || {};
    if (o.order === "random") {
      var ro = ap.randomOrder || [];
      var i = ro.indexOf(ap.list.index);
      if (i >= 0 && ro.length === n) return ro[(i + 1) % ro.length];
      return Math.floor(Math.random() * n);
    }
    return (ap.list.index + 1) % n;
  }

  /* 试着让它继续出声；被浏览器拦就退避重试几次 */
  function kick(ap, tries) {
    tries = tries || 0;
    if (!ap || !ap.audio || !ap.audio.paused) return;
    // 用户已经暂停（例如在最后一秒按了暂停）→ 不要自动接下一首
    if (typeof window.__mmWantPlay === "function" && !window.__mmWantPlay()) return;
    try {
      var p = ap.play();
      if (p && typeof p.catch === "function") {
        p.catch(function () {
          if (tries < 4) setTimeout(function () { kick(ap, tries + 1); }, 400 * (tries + 1));
        });
      }
    } catch (e) {}
    if (tries < 4) {
      setTimeout(function () {
        if (ap.audio && ap.audio.paused) kick(ap, tries + 1);
      }, 500 * (tries + 1));
    }
  }

  function bind(ap) {
    if (!ap || !ap.audio || ap.__mmAutoNext) return;
    ap.__mmAutoNext = true;

    ap.audio.addEventListener("ended", function () {
      var loopOne = (ap.options || {}).loop === "one";
      waiting = { ap: ap, idx: ap.list.index };
      /* 注意执行顺序：APlayer 自己的 ended 处理先跑（它注册得早），会立刻切到下一首并触发
         listswitch；我们这个 handler 反而在它之后执行，此时 waiting.idx 已经是新歌的索引，
         若还按「index 没变就补切」判断，就会一次跳两首。
         唯一可靠的判据是 audio.ended —— APlayer 切歌后它会变回 false。 */
      setTimeout(function () {
        if (!waiting || waiting.ap !== ap) return;
        waiting = null;
        var au = ap.audio;
        if (!au || !au.ended) return; // 已经切走了，什么都不做

        if (loopOne) {
          try { ap.seek(0); } catch (e) {}
          kick(ap, 0);
          return;
        }
        // 走到这里 = 真的播完了但没切（后台被冻结等）
        try { ap.list.switch(nextIdx(ap)); } catch (e) {}
        kick(ap, 0);
      }, 1200);
    });

    // APlayer 自己切歌成功时，这里只负责确保真的开始出声
    try {
      ap.on("listswitch", function () {
        if (waiting && waiting.ap === ap) waiting = null;
        setTimeout(function () { kick(ap, 0); }, 120);
      });
    } catch (e) {}

    /* 后台兜底：切后台/锁屏后 timeupdate 会被节流甚至停掉，ended 也可能不触发。
       判据用 au.ended（浏览器自己确认已播完），不用「离结尾还有 0.6 秒」这种估算，
       否则会和 APlayer 自己的切歌抢跑，出现一次跳两首。 */
    if (!ap.__mmEndGuard) {
      var endedSince = 0;
      ap.__mmEndGuard = setInterval(function () {
        var au = ap.audio;
        if (!au || au.paused) {
          endedSince = 0;
          return;
        }
        if (!au.ended) {
          endedSince = 0;
          return;
        }
        // 已经播完但还停在这一首：先给 APlayer 2 秒自己处理，之后才介入
        if (!endedSince) {
          endedSince = Date.now();
          return;
        }
        if (Date.now() - endedSince < 2000) return;
        if (ap.__mmSwitching) return;
        ap.__mmSwitching = true;
        endedSince = 0;
        var loopOne = (ap.options || {}).loop === "one";
        if (loopOne) {
          try { ap.seek(0); } catch (e) {}
        } else {
          try { ap.list.switch(nextIdx(ap)); } catch (e) {}
        }
        kick(ap, 0);
        setTimeout(function () { ap.__mmSwitching = false; }, 1500);
      }, 2000);
    }
  }

  function scan() {
    bind(getAp());
  }

  scan();
  var n = 0;
  var t = setInterval(function () { n++; scan(); if (n > 40) clearInterval(t); }, 400);
  document.addEventListener("pjax:complete", function () { setTimeout(scan, 400); });
})();
