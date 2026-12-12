(function () {
  "use strict";
  if (window.self !== window.top) return;

  const WORKER_ID = "thin_v1248_" + Math.random().toString(36).slice(2, 8);
  const IS_VIDS = location.hostname === "docs.google.com" && location.pathname.startsWith("/videos/");
  let vidsInFlightCount = 0;
  let enabled = true;
  let busy = false;
  let busySince = 0;
  let activeJobId = null;
  let cooldownUntil = 0;
  let pillEl = null;
  let clearingAll = false;
  let lastClearToken = "";
  let uploadingImgs = false;
  let lastUploadToken = "";

  // ==================== 8788 批量指令：全清当前 Flow 项目媒体 ====================
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  function findMediaTiles() {
    const raw = Array.from(
      document.querySelectorAll("flow-video-tile, flow-image-tile, flow-media-tile, [data-testid='media-tile']")
    );
    return raw.filter((el) => {
      if (!el || !el.isConnected) return false;
      const tag = (el.tagName || "").toLowerCase();
      if (tag === "flow-pending-tile") return false;
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 20;
    });
  }

  function clickEl(el) {
    if (!el) return;
    try {
      el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      el.click();
    } catch (_e) {}
  }

  function findDeleteMenuItem() {
    const panes = Array.from(
      document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .mat-mdc-menu-panel button, [role="menu"] button, [role="menu"] [role="menuitem"]')
    );
    return panes.find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      const txt = ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).trim().toLowerCase();
      return /(^|\s)(delete|remove|删除|刪除)(\s|$)/i.test(txt) || txt.includes("delete") || txt.includes("删除") || txt.includes("刪除");
    });
  }

  function findConfirmDialogBtn() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], mat-dialog-container, .mdc-dialog'));
    for (const dlg of dialogs) {
      const r = dlg.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const btns = Array.from(dlg.querySelectorAll("button"));
      const hit = btns.find((b) => {
        const txt = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim().toLowerCase();
        return /^(delete|confirm|remove|删除|刪除|确定|確定|確認)$/i.test(txt) || /delete|删除|刪除/i.test(txt);
      });
      if (hit) return hit;
    }
    return null;
  }

  async function deleteOneTile(tile) {
    try {
      tile.scrollIntoView({ block: "center", behavior: "instant" });
    } catch (_e) {}
    tile.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    tile.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await sleepMs(80);

    // 1. 优先找卡片内直接暴露的删除按钮
    const btns = Array.from(tile.querySelectorAll("button"));
    let directDel = btns.find((b) => {
      const aria = (b.getAttribute("aria-label") || "").toLowerCase();
      const txt = (b.innerText || "").trim().toLowerCase();
      return (aria.includes("delete") || aria.includes("删除") || aria.includes("刪除")) && !aria.includes("prompt");
    });
    if (directDel) {
      clickEl(directDel);
    } else {
      // 2. 找卡片上的“更多 (more_vert / more_horiz)”菜单按钮
      let moreBtn = btns.find((b) => {
        const aria = (b.getAttribute("aria-label") || "").toLowerCase();
        const iconTxt = (b.innerText || "").trim().toLowerCase();
        return (
          b.getAttribute("aria-haspopup") === "menu" ||
          aria.includes("more") ||
          aria.includes("更多") ||
          aria.includes("options") ||
          iconTxt === "more_vert" ||
          iconTxt === "more_horiz"
        );
      });
      if (!moreBtn && btns.length > 0) {
        moreBtn = btns[btns.length - 1];
      }
      if (!moreBtn) return false;
      clickEl(moreBtn);

      let menuItem = null;
      for (let i = 0; i < 8; i++) {
        await sleepMs(80);
        menuItem = findDeleteMenuItem();
        if (menuItem) break;
      }
      if (!menuItem) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return false;
      }
      clickEl(menuItem);
    }

    // 3. 如弹出确认框，自动点确认
    for (let i = 0; i < 6; i++) {
      await sleepMs(100);
      const confirmBtn = findConfirmDialogBtn();
      if (confirmBtn) {
        clickEl(confirmBtn);
        break;
      }
      if (!tile.isConnected) break;
    }

    // 4. 等待当前卡片从 DOM 移除
    for (let i = 0; i < 10; i++) {
      if (!tile.isConnected) break;
      await sleepMs(100);
    }
    return true;
  }

  async function runClearAllMedia(token) {
    if (clearingAll) return;
    if (!location.pathname.includes("/project")) return;

    clearingAll = true;
    lastClearToken = token;
    let deletedCount = 0;
    let emptyRounds = 0;
    let failStreak = 0;
    renderPill("🗑️ 批量全清中...", "#991b1b");

    try {
      while (emptyRounds < 2 && failStreak < 5) {
        const tiles = findMediaTiles();
        if (!tiles.length) {
          emptyRounds++;
          window.scrollBy(0, 400);
          await sleepMs(450);
          continue;
        }
        emptyRounds = 0;
        const success = await deleteOneTile(tiles[0]);
        if (success) {
          deletedCount++;
          failStreak = 0;
          renderPill(`🗑️ 全清中 (已删 ${deletedCount})`, "#991b1b");
          await sleepMs(220);
        } else {
          failStreak++;
          await sleepMs(300);
        }
      }
    } finally {
      clearingAll = false;
      renderPill(`✅ 已全清 ${deletedCount} 个媒体`, "#065f46");
      chrome.runtime.sendMessage(
        {
          type: "THIN_REPORT",
          payload: {
            job_id: "clear_media",
            status: "clear_done",
            worker_id: WORKER_ID,
            deleted_count: deletedCount,
            clear_token: token,
          },
        },
        () => {}
      );
    }
  }

  // ==================== 多浏览器防睡眠 / 防后台节流保活 ====================
  let audioCtx = null;
  let audioStarted = false;
  let wakeLockObj = null;
  let keepAlivePort = null;

  // 1. 静音 Web Audio：防止浏览器将后台/未聚焦标签页的定时器降频或冻结
  function ensureSilentAudio() {
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        audioCtx = new AC();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.value = 1;
        gain.gain.value = 0.00001; // 极微弱静音，避免完全 0 被部分内核优化掉
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
        audioStarted = true;
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
    } catch (_e) {}
  }

  // 2. Web Lock：持有长期锁降低标签页被内存节省程序丢弃/休眠的概率
  try {
    if (navigator.locks && typeof navigator.locks.request === "function") {
      navigator.locks.request("thin_bridge_keepalive_" + WORKER_ID, () => new Promise(() => {}));
    }
  } catch (_e) {}

  // 3. WakeLock（标签页可见时辅助防休眠）
  async function ensureWakeLock() {
    try {
      if (document.visibilityState === "visible" && navigator.wakeLock && !wakeLockObj) {
        wakeLockObj = await navigator.wakeLock.request("screen");
        wakeLockObj.addEventListener("release", () => {
          wakeLockObj = null;
        });
      }
    } catch (_e) {}
  }

  // 4. 扩展长连接心跳：保活 MV3 Service Worker 与系统级 power.requestKeepAwake
  function connectKeepAlivePort() {
    try {
      keepAlivePort = chrome.runtime.connect({ name: "thin-keepalive" });
      keepAlivePort.onDisconnect.addListener(() => {
        keepAlivePort = null;
        setTimeout(connectKeepAlivePort, 3000);
      });
    } catch (_e) {
      keepAlivePort = null;
    }
  }

  function startAntiSleep() {
    ensureSilentAudio();
    ensureWakeLock();
    connectKeepAlivePort();
    // 任意用户交互时自动唤醒 AudioContext（突破无手势自动播放限制）
    const unlock = () => {
      ensureSilentAudio();
      ensureWakeLock();
    };
    window.addEventListener("pointerdown", unlock, { passive: true });
    window.addEventListener("keydown", unlock, { passive: true });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        ensureWakeLock();
        ensureSilentAudio();
      }
    });
    setInterval(() => {
      if (audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
      try {
        if (keepAlivePort) {
          keepAlivePort.postMessage({ type: "ping", workerId: WORKER_ID });
        } else {
          chrome.runtime.sendMessage({ type: "THIN_PING" }, () => {
            void chrome.runtime.lastError;
          });
        }
      } catch (_e) {}
    }, 25000);
  }

  let _lastPillText = "🟢 极薄桥接: 待命";
  let _lastPillBg = "#065f46";
  function renderPill(text, bg) {
    if (text) _lastPillText = String(text);
    if (bg) _lastPillBg = bg;
    if (!pillEl) {
      pillEl = document.createElement("div");
      pillEl.style.cssText =
        "position:fixed;bottom:14px;right:14px;z-index:2147483647;padding:7px 12px;border-radius:999px;" +
        "font:600 12px/1.2 'Microsoft YaHei',sans-serif;color:#fff;cursor:pointer;" +
        "box-shadow:0 4px 14px rgba(0,0,0,0.4);user-select:none;";
      pillEl.title = "防睡眠保活已启用 · 点击暂停/恢复极薄接单";
      pillEl.addEventListener("click", () => {
        ensureSilentAudio();
        enabled = !enabled;
        renderPill(enabled ? "🟢 极薄桥接: 待命" : "⏸️ 极薄桥接: 已暂停", enabled ? "#065f46" : "#475569");
      });
      document.body.appendChild(pillEl);
    }
    const credSuffix =
      IS_VIDS
        ? (cachedFlowCreditsText ? ` · 🎬 ${cachedFlowCreditsText}` : "")
        : (typeof cachedFlowPoints === "number" && !String(text || "").includes("分")
            ? ` · ${cachedFlowPoints < 7 ? "💸" : "🔋"} ${cachedFlowPoints}分`
            : "");
    pillEl.textContent = String(text || "") + credSuffix;
    if (bg) pillEl.style.background = bg;
  }

  async function refreshCreditsAndSync(retryIfUnchanged = false) {
    if (IS_VIDS) return;
    try {
      const beforePts = cachedFlowPoints;
      lastFlowPointsProbeAt = 0;
      lastAvatarProbeAt = 0;
      const pts = await probeFlowPoints(true, true);
      renderPill(_lastPillText, _lastPillBg);
      chrome.runtime.sendMessage(
        {
          type: "THIN_REPORT",
          payload: {
            job_id: "credits_sync",
            status: "credits_update",
            worker_id: WORKER_ID,
            credits: pts,
            credits_text: cachedFlowCreditsText,
            quota_exhausted: typeof pts === "number" ? pts < 14 : undefined,
          },
        },
        () => { void chrome.runtime.lastError; }
      );
      // 若 Flow 后端扣费结算有延迟导致首次仍读到旧余额，4.5 秒后再静默补测一次
      if (retryIfUnchanged && beforePts !== null && pts === beforePts) {
        setTimeout(() => { refreshCreditsAndSync(false); }, 4500);
      }
    } catch (_e) {}
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin || !ev.data) return;
    if (ev.data.type === "THIN_UPLOAD_IMAGES_DONE") {
      uploadingImgs = false;
      const up = Number(ev.data.uploaded || 0);
      const fl = Number(ev.data.failed || 0);
      renderPill(`📤 已传 ${up} 张参考图${fl ? ` (${fl} 失败)` : ""}`, fl && !up ? "#991b1b" : "#065f46");
      chrome.runtime.sendMessage(
        {
          type: "THIN_REPORT",
          payload: {
            job_id: "upload_images",
            status: "upload_done",
            worker_id: WORKER_ID,
            uploaded_count: up,
            failed_count: fl,
          },
        },
        () => {}
      );
      return;
    }
    if (ev.data.type === "THIN_PAGE_REPORT") {
      const p = ev.data.payload || {};
      const pendingTiles = IS_VIDS ? vidsInFlightCount : document.querySelectorAll("flow-pending-tile").length;
      if (p.status === "submitted") {
        if (IS_VIDS) vidsInFlightCount = Math.max(1, vidsInFlightCount + 1);
        if (!activeJobId || p.job_id === activeJobId) {
          busy = false;
          activeJobId = null;
        }
        const waitMs = IS_VIDS ? (8000 + Math.floor(Math.random() * 4000)) : (10000 + Math.floor(Math.random() * 4000));
        cooldownUntil = Date.now() + waitMs;
        if (!IS_VIDS) {
          lastFlowPointsProbeAt = 0;
          lastAvatarProbeAt = 0;
          forceNextProbe = true;
          setTimeout(() => { refreshCreditsAndSync(true); }, 3500);
        }
        renderPill(IS_VIDS ? `🎬 Vids 生成中 (${pendingTiles}/1) · 冷却 ${Math.round(waitMs / 1000)}s` : `⏳ 并发 ${pendingTiles}/2 · 冷却 ${Math.round(waitMs / 1000)}s`, "#0369a1");
      } else if (p.status === "completed") {
        if (IS_VIDS) vidsInFlightCount = Math.max(0, vidsInFlightCount - 1);
        lastFlowPointsProbeAt = 0;
        lastAvatarProbeAt = 0; // 任务完成后强制实时刷新积分
        forceNextProbe = true;
        if (!IS_VIDS) setTimeout(() => { refreshCreditsAndSync(true); }, 1800);
        // completed 是之前已提交视频生成完成的异步通知，绝不能解除当前正在提交任务的 busy 锁
        renderPill(IS_VIDS ? "⬇️ Vids 已收割回传" : `⬇️ 已收割回传 (并发 ${pendingTiles}/2)`, "#065f46");
      } else if (p.status === "failed") {
        lastAvatarProbeAt = 0;
        if (IS_VIDS && p.job_id !== activeJobId) vidsInFlightCount = Math.max(0, vidsInFlightCount - 1);
        if (!activeJobId || p.job_id === activeJobId) {
          busy = false;
          activeJobId = null;
        }
        const errTxt = String(p.error || "");
        if (!(/未检测到新|未产生新/.test(errTxt)) && /积分|credit|quota|余额|额度|限额|限額|上限|点数|點數|insufficient|out of credits/i.test(errTxt)) {
          cooldownUntil = Date.now() + 3600000; // 额度耗尽暂停1小时，自动交由其他浏览器继续
          renderPill("💸 额度用完 · 已交由其他浏览器", "#831843");
        } else if (/人数|limit|busy|429|拥挤|稍后/i.test(errTxt)) {
          cooldownUntil = Date.now() + 60000;
          renderPill("⚠️ 账号拥挤 · 退避冷却 60s", "#991b1b");
        } else {
          renderPill(`⚠️ 提交失败 (并发 ${pendingTiles}/2)`, "#991b1b");
        }
      }
      const reportPayload = Object.assign({ worker_id: WORKER_ID }, p);
      if (cachedFlowPoints !== null && cachedFlowPoints !== undefined && reportPayload.credits === undefined) {
        reportPayload.credits = cachedFlowPoints;
      }
      if (cachedFlowCreditsText && !reportPayload.credits_text) {
        reportPayload.credits_text = cachedFlowCreditsText;
      }
      chrome.runtime.sendMessage({ type: "THIN_REPORT", payload: reportPayload }, () => {});
    }
  });

  let cachedFlowPoints = null;
  let cachedFlowEmail = "";
  let cachedFlowCreditsText = "";
  let lastFlowPointsProbeAt = 0;
  let lastAvatarProbeAt = 0;
  let lastProbeCreditsToken = "";
  let forceNextProbe = false;
  let flowPointsProbing = null;

  function parseFlowCreditNumber(str) {
    if (!str) return null;
    const clean = String(str).replace(/,/g, "");
    const m = clean.match(/(\d+)/);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    return !isNaN(n) && n >= 0 && n < 1000000 ? n : null;
  }

  function readFlowPointsFromDom() {
    if (IS_VIDS) return 9999;
    try {
      const span = document.querySelector("span.credits-count, [class*='credits-count'], [class*='credit-count'], [data-testid*='credit' i]");
      if (span) {
        const n = parseFlowCreditNumber(span.textContent);
        if (n !== null) return n;
      }
      const link = document.querySelector("a.credits-link, a[href*='flow_ai_credits_page'], a[href*='credits']");
      if (link) {
        const n = parseFlowCreditNumber(link.textContent);
        if (n !== null) return n;
      }
      const containers = document.querySelectorAll(
        "flow-account-panel, .flow-account-panel-overlay, .cdk-overlay-pane, [role='menu'], [role='dialog'], [role='tooltip'], mat-menu-panel, .mat-mdc-menu-panel, header, nav"
      );
      for (const panel of containers) {
        for (const el of panel.querySelectorAll("span, div, a, p, button")) {
          if (el.children.length > 6) continue;
          const t = (el.textContent || "").trim();
          if (!t || t.length > 100) continue;
          if (/will\s+use|will\s+cost|consumir|消耗|花[费費]|需[要]?用|사용합니다|потребу|이\s*작업|を消費|verbraucht|utilisera/i.test(t)) continue;
          if (
            t.includes("点数") ||
            t.includes("點數") ||
            t.includes("积分") ||
            t.includes("積分") ||
            /credits?|points?|ai\s*credits?|cr[eé]ditos?|cr[eé]dits?|crediti|puntos?|pontos?|크레딧|포인트|クレジット|ポイント|guthaben|kredyt|środk|punkt|tegoed|кредит|балл|kredi|t[íi]n\s*d[ụu]ng|google\s*flow/i.test(t) ||
            /\b[\d,]+\s*點\b/.test(t)
          ) {
            let n = parseFlowCreditNumber(t);
            if (n !== null) return n;
            if (el.parentElement) {
              n = parseFlowCreditNumber(el.parentElement.textContent);
              if (n !== null) return n;
            }
          }
        }
      }
    } catch (_e) {}
    return null;
  }

  function probePointsViaMain(allowAvatarClick, force) {
    return new Promise((resolve) => {
      const reqId = "cr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
      let done = false;
      const onMsg = (ev) => {
        if (ev.source !== window || ev.origin !== location.origin || !ev.data || ev.data.type !== "THIN_CREDITS_RESULT") return;
        if (ev.data.requestId !== reqId) return;
        done = true;
        window.removeEventListener("message", onMsg);
        resolve(ev.data);
      };
      window.addEventListener("message", onMsg);
      window.postMessage({ type: "THIN_PROBE_CREDITS", requestId: reqId, allowAvatarClick, force }, location.origin);
      setTimeout(() => {
        if (done) return;
        window.removeEventListener("message", onMsg);
        resolve({ credits: readFlowPointsFromDom(), email: cachedFlowEmail || "", creditsText: cachedFlowCreditsText || "" });
      }, 10000);
    });
  }

  async function probeFlowPoints(allowAvatarClick, force = false) {
    if (IS_VIDS) {
      const res = await probePointsViaMain(false, force);
      if (res && res.email) cachedFlowEmail = String(res.email).trim();
      cachedFlowCreditsText = (res && res.creditsText) ? String(res.creditsText).trim() : "Vids 秒数模式";
      cachedFlowPoints = (res && res.credits !== null && res.credits !== undefined) ? Number(res.credits) : null;
      lastFlowPointsProbeAt = Date.now();
      return cachedFlowPoints;
    }
    if (!force && Date.now() - lastFlowPointsProbeAt < 15000 && cachedFlowPoints !== null) return cachedFlowPoints;
    if (flowPointsProbing) return flowPointsProbing;
    flowPointsProbing = (async () => {
      try {
        if (allowAvatarClick) lastAvatarProbeAt = Date.now();
        const res = await probePointsViaMain(allowAvatarClick, force);
        if (res && res.email) cachedFlowEmail = String(res.email).trim();
        if (res && res.creditsText) cachedFlowCreditsText = String(res.creditsText).trim();
        if (res && res.credits !== null && res.credits !== undefined) {
          cachedFlowPoints = Number(res.credits);
        } else {
          const domPts = readFlowPointsFromDom();
          if (domPts !== null) cachedFlowPoints = domPts;
        }
        lastFlowPointsProbeAt = Date.now();
        return cachedFlowPoints;
      } catch (_e) {
        return cachedFlowPoints;
      } finally {
        flowPointsProbing = null;
      }
    })();
    return flowPointsProbing;
  }

  async function pollOnce() {
    if (!enabled) return;
    const isProjectPage = IS_VIDS || location.pathname.includes("/project");
    const forceNow = forceNextProbe;
    forceNextProbe = false;
    const pendingTiles = isProjectPage ? (IS_VIDS ? vidsInFlightCount : document.querySelectorAll("flow-pending-tile").length) : 0;
    const bodyTxt = (document.body?.innerText || "");
    const hasQuotaText = /out of credits|run out of|not enough credits|insufficient credits|no credits|积分不足|積分不足|点数不足|點數不足/i.test(bodyTxt);
    const shouldAvatarClick =
      (forceNow || (cachedFlowPoints === null && Date.now() - lastAvatarProbeAt > 12000) || Date.now() - lastAvatarProbeAt > 25000) &&
      (forceNow || cachedFlowPoints === null || pendingTiles === 0);
    const pts = await probeFlowPoints(shouldAvatarClick, forceNow);
    const acctLabel = cachedFlowEmail || (IS_VIDS ? "Vids" : "Flow");

    if (!isProjectPage) {
      renderPill("🟡 请进入 Flow 项目页再接单", "#854d0e");
      chrome.runtime.sendMessage(
        { type: "THIN_NEXT_JOB", workerId: WORKER_ID, account: acctLabel, credits: pts, creditsText: cachedFlowCreditsText, quotaExhausted: hasQuotaText },
        (resp) => {
          const d = resp && resp.ok && resp.data ? resp.data : {};
          if (d.reload_ext_token) {
            let already = false;
            try { already = sessionStorage.getItem("__thin_last_reload_tok") === d.reload_ext_token; } catch (_re) {}
            if (!already) {
              try { sessionStorage.setItem("__thin_last_reload_tok", d.reload_ext_token); } catch (_re) {}
              window.postMessage({ type: "THIN_SCHEDULE_PAGE_RELOAD", delayMs: 1800 }, location.origin);
              chrome.runtime.sendMessage({ type: "THIN_RELOAD_SELF" }, () => {});
              return;
            }
          }
          if (d.probe_credits_token && d.probe_credits_token !== lastProbeCreditsToken) {
            lastProbeCreditsToken = d.probe_credits_token;
            forceNextProbe = true;
          }
          if (d.close_tab) {
            chrome.runtime.sendMessage({ type: "THIN_CLOSE_TAB" }, () => {});
          }
        }
      );
      return;
    }
    // Always scan DOM for newly completed videos even while submitting/cooling/slots full
    window.postMessage({ type: "THIN_SCAN_DOM" }, location.origin);
    if (busy && busySince > 0 && Date.now() - busySince > 55000) {
      busy = false;
      busySince = 0;
    }
    if (clearingAll || uploadingImgs || busy) return;
    const maxSlots = IS_VIDS ? 1 : 2;

    if (pendingTiles >= maxSlots) {
      renderPill(IS_VIDS ? "🎬 Vids 正在生成中，等待出片..." : `⏳ 槽位已满 (${pendingTiles}/2)，等待完成`, "#92400e");
      return;
    }
    // 仅检测实时弹出的 toast/alert 限流提示，绝不扫全页历史文字导致 0/2 空闲浏览器陷入永久 45s 死冷却
    const liveAlertTxt = Array.from(document.querySelectorAll('[role="alert"], snack-bar-container, simple-snack-bar, mat-snack-bar-container'))
      .map((n) => (n.innerText || "").trim())
      .join(" ");
    if (/使用人数过多|当前使用人数|too many requests|high demand|try again later/i.test(liveAlertTxt)) {
      cooldownUntil = Math.max(cooldownUntil, Date.now() + 20000);
    }
    const remMs = cooldownUntil - Date.now();
    if (remMs > 0) {
      // 若当前 0/2 完全空闲且仅剩普通提交冷却（非 1 小时额度耗尽锁），最多保留 6s 避免干等
      if (!IS_VIDS && pendingTiles === 0 && remMs > 6000 && remMs <= 35000) {
        cooldownUntil = Date.now() + 6000;
      }
      const showSec = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 1000));
      renderPill(IS_VIDS ? `🎬 Vids 冷却 ${showSec}s` : `⏳ 并发 ${pendingTiles}/2 · 冷却 ${showSec}s`, "#0369a1");
      // 冷却期间也保持轻量心跳以接收控制台的 close_tab / probe_credits 指令
      chrome.runtime.sendMessage(
        { type: "THIN_NEXT_JOB", workerId: WORKER_ID, account: acctLabel, credits: pts, creditsText: cachedFlowCreditsText, quotaExhausted: hasQuotaText },
        (resp) => {
          const d = resp && resp.ok && resp.data ? resp.data : {};
          if (d.reload_ext_token) {
            try {
              if (sessionStorage.getItem("__thin_last_reload_tok") !== d.reload_ext_token) {
                window.__thinPendingReloadTok = d.reload_ext_token;
              }
            } catch (_re) {}
          }
          if (d.probe_credits_token && d.probe_credits_token !== lastProbeCreditsToken) {
            lastProbeCreditsToken = d.probe_credits_token;
            forceNextProbe = true;
          }
          if (d.close_tab) {
            chrome.runtime.sendMessage({ type: "THIN_CLOSE_TAB" }, () => {});
          }
        }
      );
      return;
    }
    // 若刚才忙时收到过远程热重载指令，等空闲后立即静默热重载扩展并刷新标签页（不关闭浏览器）
    if (window.__thinPendingReloadTok) {
      const tok = window.__thinPendingReloadTok;
      window.__thinPendingReloadTok = "";
      try { sessionStorage.setItem("__thin_last_reload_tok", tok); } catch (_re) {}
      renderPill("🔄 正在热重载插件...", "#0369a1");
      window.postMessage({ type: "THIN_SCHEDULE_PAGE_RELOAD", delayMs: 1800 }, location.origin);
      chrome.runtime.sendMessage({ type: "THIN_RELOAD_SELF" }, () => {});
      return;
    }
    chrome.runtime.sendMessage({ type: "THIN_NEXT_JOB", workerId: WORKER_ID, account: acctLabel, credits: pts, creditsText: cachedFlowCreditsText, quotaExhausted: hasQuotaText }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) {
        renderPill("🔴 控制台未连接", "#7f1d1d");
        return;
      }
      const d = resp.data || {};
      if (d.reload_ext_token) {
        let already = false;
        try { already = sessionStorage.getItem("__thin_last_reload_tok") === d.reload_ext_token; } catch (_re) {}
        if (!already) {
          try { sessionStorage.setItem("__thin_last_reload_tok", d.reload_ext_token); } catch (_re) {}
          renderPill("🔄 正在热重载插件...", "#0369a1");
          window.postMessage({ type: "THIN_SCHEDULE_PAGE_RELOAD", delayMs: 1800 }, location.origin);
          chrome.runtime.sendMessage({ type: "THIN_RELOAD_SELF" }, () => {});
          return;
        }
      }
      if (d.probe_credits_token && d.probe_credits_token !== lastProbeCreditsToken) {
        lastProbeCreditsToken = d.probe_credits_token;
        forceNextProbe = true;
      }
      if (d.close_tab) {
        chrome.runtime.sendMessage({ type: "THIN_CLOSE_TAB" }, () => {});
        return;
      }
      if (d.clear_media_token && d.clear_media_token !== lastClearToken) {
        runClearAllMedia(d.clear_media_token);
        return;
      }
      if (d.upload_images_token && d.upload_images_token !== lastUploadToken && Array.isArray(d.upload_images)) {
        lastUploadToken = d.upload_images_token;
        uploadingImgs = true;
        renderPill(`📤 正在上传 ${d.upload_images.length} 张图...`, "#0369a1");
        window.postMessage({ type: "THIN_UPLOAD_IMAGES", token: d.upload_images_token, images: d.upload_images }, location.origin);
        return;
      }
      if (d.paused) {
        cooldownUntil = Math.max(cooldownUntil, Date.now() + 60000);
        renderPill(`💸 ${d.paused_reason || "额度已耗尽"} · 已切其他浏览器`, "#831843");
        return;
      }
      if (d.pending_uuids && d.pending_uuids.length) {
        window.postMessage({ type: "THIN_HARVEST_UUIDS", items: d.pending_uuids }, location.origin);
      }
      if (d.pending_vids_jobs && d.pending_vids_jobs.length) {
        window.postMessage({ type: "THIN_HARVEST_VIDS", items: d.pending_vids_jobs }, location.origin);
      }
      if (d.has_job && d.job) {
        busy = true;
        busySince = Date.now();
        activeJobId = d.job.job_id;
        renderPill(`🚀 提交中: ${d.job.clip_name.slice(0, 18)}`, "#1d4ed8");
        window.postMessage({ type: "THIN_EXEC_JOB", job: d.job }, location.origin);
      } else {
        renderPill("🟢 极薄桥接: 待命", "#065f46");
      }
    });
  }

  function pollSubmittedHarvest() {
    if (IS_VIDS || !enabled) return;
    try {
      chrome.runtime.sendMessage({ type: "THIN_GET_SUBMITTED" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) return;
        const items = Array.isArray(res.items) ? res.items : [];
        if (items.length > 0) {
          window.postMessage(
            { type: "THIN_HARVEST_FLOW_JOBS", items, myAccount: String(cachedFlowEmail || "").toLowerCase() }, location.origin);
        }
      });
    } catch (_e) {}
  }

  renderPill("🟢 极薄桥接: 启动中", "#1e293b");
  startAntiSleep();
  setInterval(pollOnce, 2000);
  setTimeout(pollOnce, 1500);
  setTimeout(pollSubmittedHarvest, 2500);
  setInterval(pollSubmittedHarvest, 7000);
})();
