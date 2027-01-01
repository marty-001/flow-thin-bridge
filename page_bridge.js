(function () {
  "use strict";
  const IS_VIDS = location.hostname === "docs.google.com" && location.pathname.startsWith("/videos/");
  const pendingQueue = [];
  const pendingUuidMap = new Map(); // uuid -> jobId
  const submittedByNetJobIds = new Set(); // jobId confirmed via XHR/fetch submit UUID
  const completedJobIds = new Set(); // jobId already reported completed
  const seenUuids = new Set();
  const resolvingUuids = new Set();
  let pendingAutoUploadDt = null;
  const origInputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (pendingAutoUploadDt && this.type === "file") {
      try {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set;
        if (setter) setter.call(this, pendingAutoUploadDt.files);
        else this.files = pendingAutoUploadDt.files;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        pendingAutoUploadDt = null;
        return; // 拦截系统文件选择框弹窗，静默完成上传
      } catch (e) {}
    }
    return origInputClick.apply(this, arguments);
  };
  const origShowOpenFilePicker = window.showOpenFilePicker;
  if (typeof origShowOpenFilePicker === "function") {
    window.showOpenFilePicker = async function () {
      if (pendingAutoUploadDt && pendingAutoUploadDt.files && pendingAutoUploadDt.files.length) {
        const list = Array.from(pendingAutoUploadDt.files);
        pendingAutoUploadDt = null;
        return list.map((f) => ({ kind: "file", name: f.name, getFile: async () => f }));
      }
      return origShowOpenFilePicker.apply(this, arguments);
    };
  }

  let lastBatchUrl = "";
  let lastBatchAt = "";
  let currentSubmittingJobId = "";

  // Hook Angular Flow instances passively (skip on Google Vids)
  if (!IS_VIDS) {
    const origNs = window.default_AiSandboxAngularFrontend ?? {};
    window.default_AiSandboxAngularFrontend = new Proxy(origNs, {
      set(target, prop, val, receiver) {
        if (typeof val === "function") {
          try {
            const s = val.toString();
            if (s.startsWith("class")) {
              if (s.includes('("pageContainer"') && s.includes('("tilesContainer"')) {
                const C = val;
                val = class extends C {
                  constructor(...a) {
                    super(...a);
                    window.__thinPageInst = this;
                    setTimeout(() => {
                      try {
                        // 保留页面当前模型，交由每个任务的 job.model 精确切换（支持 Omni 1.1 / Veo）
                      } catch (e) {}
                    }, 1500);
                  }
                };
              } else if (s.includes("this.references().length")) {
                const C = val;
                val = class extends C { constructor(...a) { super(...a); window.__thinPromptBox = this; } };
              }
            }
          } catch (e) {}
        }
        return Reflect.set(target, prop, val, receiver);
      },
    });
  }

  // Passively intercept batchexecute video URLs (handle 1..N-escaped \u003d, \x3d, \u0026, \/ and DOM <video> fallback)
  function decodeFlowUrlText(raw) {
    return String(raw || "")
      .replace(/\\+u003d/gi, "=")
      .replace(/\\+x3d/gi, "=")
      .replace(/\\+u0026/gi, "&")
      .replace(/\\+x26/gi, "&")
      .replace(/\\+\//g, "/")
      .replace(/\\+([=&?])/g, "$1")
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }

  function findDomSignedUrl(uuidHint) {
    const videos = Array.from(document.querySelectorAll("video"));
    for (const v of videos) {
      const u = v.currentSrc || v.src || "";
      if (u.includes("/video/") && u.includes("Signature=") && (!uuidHint || u.includes(uuidHint))) {
        return u;
      }
    }
    return "";
  }

  function isPureAngularSignal(fn) {
    if (typeof fn !== "function" || fn.length !== 0) return false;
    try {
      if (typeof fn.set === "function" || typeof fn.asReadonly === "function") return true;
      if (Object.getOwnPropertySymbols(fn).length > 0) return true;
    } catch (_e) {}
    return false;
  }

  function snapshotDomVideos() {
    for (const v of document.querySelectorAll("video")) {
      const u = v.currentSrc || v.src || "";
      const m = u.match(/\/video\/([a-f0-9-]{8,})/i);
      if (m) seenUuids.add(m[1]);
    }
    try {
      const pInst = window.__thinPageInst || window.pageInstance;
      if (pInst && typeof pInst === "object") {
        for (const k of Object.keys(pInst)) {
          let val;
          try { val = pInst[k]; } catch (_e) { continue; }
          let arr = Array.isArray(val) ? val : null;
          if (!arr && isPureAngularSignal(val)) {
            try { const r = val(); if (Array.isArray(r)) arr = r; } catch (_e) {}
          }
          if (Array.isArray(arr)) {
            for (const it of arr) {
              if (it && typeof it === "object" && it.type === "VIDEO") {
                if (it.primaryMediaId) seenUuids.add(String(it.primaryMediaId));
                if (it.id) seenUuids.add(String(it.id));
              }
            }
          }
        }
      }
    } catch (_e) {}
  }

  function normMatchText(s) {
    return String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function foldAscii(s) {
    return String(s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function extractAsciiDialogueSnippets(prompt) {
    const p = String(prompt || "");
    const speakM = p.match(/speaks? the following text in full:\s*([^\r\n]+)/i);
    const body = speakM && speakM[1] ? speakM[1].trim() : extractUniqueSnippet(p);
    const folded = foldAscii(body);
    if (!folded) return [];
    if (folded.length <= 140) return [folded];
    const out = [folded.slice(0, 44)];
    const midStart = Math.max(20, Math.floor((folded.length - 40) / 2));
    out.push(folded.slice(midStart, midStart + 40));
    out.push(folded.slice(-36));
    return out;
  }

  function snippetsMatchAll(snippets, foldedHaystack) {
    if (!foldedHaystack || !Array.isArray(snippets) || snippets.length === 0) return false;
    let validCount = 0;
    for (const sn of snippets) {
      if (!sn) continue;
      validCount++;
      if (!foldedHaystack.includes(sn)) return false;
    }
    return validCount > 0;
  }

  const serverSubmittedJobs = new Map(); // jobId -> { jobId, clipName, snippets, account }
  const capturedResponseTexts = []; // ring buffer of recent raw response texts for replay
  let lastHarvestAccount = "";

  function findMatchingSubmittedJob(foldedHaystack, myAcc) {
    if (!foldedHaystack || serverSubmittedJobs.size === 0) return null;
    for (const job of serverSubmittedJobs.values()) {
      if (completedJobIds.has(job.jobId)) continue;
      if (myAcc && job.account && job.account !== myAcc) continue;
      if (snippetsMatchAll(job.snippets, foldedHaystack)) {
        return job;
      }
    }
    // Second pass without account filter if email wasn't probed yet
    if (!myAcc) return null;
    for (const job of serverSubmittedJobs.values()) {
      if (completedJobIds.has(job.jobId)) continue;
      if (snippetsMatchAll(job.snippets, foldedHaystack)) {
        return job;
      }
    }
    return null;
  }

  function collectSignedVideoUrlFromObj(obj, depth = 0) {
    if (!obj || depth > 8) return "";
    if (typeof obj === "string") {
      if (obj.startsWith("https://") && obj.includes("/video/") && obj.includes("Signature=")) {
        return obj;
      }
      return "";
    }
    if (Array.isArray(obj)) {
      for (const el of obj) {
        const hit = collectSignedVideoUrlFromObj(el, depth + 1);
        if (hit) return hit;
      }
      return "";
    }
    if (typeof obj === "object") {
      try {
        if (obj.window === obj || obj instanceof Node) return "";
      } catch (_e) { return ""; }
      for (const v of Object.values(obj)) {
        const hit = collectSignedVideoUrlFromObj(v, depth + 1);
        if (hit) return hit;
      }
    }
    return "";
  }

  function harvestSubmittedFromText(rawText) {
    if (!rawText || serverSubmittedJobs.size === 0) return;
    const decoded = decodeFlowUrlText(rawText);
    const fullFold = foldAscii(decoded);
    // Quick pre-check: does this response mention ANY submitted job's full dialogue?
    let anyHit = false;
    for (const job of serverSubmittedJobs.values()) {
      if (!completedJobIds.has(job.jobId) && snippetsMatchAll(job.snippets, fullFold)) {
        anyHit = true;
        break;
      }
    }
    if (!anyHit) return;

    // 1) Parse wrb.fr inner nodes
    try {
      for (const line of rawText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!isBracketJson(trimmed)) continue;
        const outer = JSON.parse(trimmed);
        if (!Array.isArray(outer)) continue;
        for (const s of outer) {
          if (Array.isArray(s) && s[0] === "wrb.fr" && typeof s[2] === "string" && isBracketJson(s[2])) {
            const inner = JSON.parse(s[2]);
            const nodes = extractCompletedMediaNodes(inner);
            for (const g of nodes) {
              if (g.type !== "video") continue;
              // Search local chunk around g.id in s[2]
              const decS2 = decodeFlowUrlText(s[2]);
              const pos = decS2.indexOf(g.id);
              const win = pos >= 0 ? decS2.slice(Math.max(0, pos - 4000), Math.min(decS2.length, pos + 6000)) : decS2;
              const hit = findMatchingSubmittedJob(foldAscii(win), lastHarvestAccount);
              if (hit && !completedJobIds.has(hit.jobId)) {
                const domUrl = findDomSignedUrl(g.id);
                if (domUrl) {
                  reportCompleted(hit.jobId, domUrl, g.id);
                } else {
                  resolveAndEmitMediaNode(g.id, hit.jobId, g.url);
                }
              }
            }
          }
        }
      }
    } catch (_e) {}

    // 2) Regex URL scan around matching dialogue in decoded text
    const urlRe = /https:\/\/[^\s"'\\<>]+(?:\/video\/|flow-content\.google|storage\.googleapis\.com|googlevideo\.com)[^\s"'\\<>]+/g;
    let m;
    while ((m = urlRe.exec(decoded)) !== null) {
      const u = m[0];
      const idx = m.index;
      const win = decoded.slice(Math.max(0, idx - 8000), Math.min(decoded.length, idx + 8000));
      const hit = findMatchingSubmittedJob(foldAscii(win), lastHarvestAccount);
      if (!hit || completedJobIds.has(hit.jobId)) continue;
      const um = u.match(/\/video\/([a-f0-9-]{8,})/i);
      const uuid = um ? um[1] : "";
      if (u.includes("Signature=") || u.includes("googlevideo.com") || u.includes("storage.googleapis.com")) {
        reportCompleted(hit.jobId, u, uuid);
      } else if (uuid) {
        const domUrl = findDomSignedUrl(uuid);
        if (domUrl) reportCompleted(hit.jobId, domUrl, uuid);
        else resolveAndEmitMediaNode(uuid, hit.jobId, u);
      }
    }
  }

  function harvestFlowFromPageInst(includePendingQueue = true) {
    if (serverSubmittedJobs.size === 0 && (!includePendingQueue || pendingQueue.length === 0)) return;
    const pInst = window.__thinPageInst || window.pageInstance;
    if (!pInst || typeof pInst !== "object") return;
    const arrays = [];
    for (const k of Object.keys(pInst)) {
      let v;
      try { v = pInst[k]; } catch (_e) { continue; }
      if (Array.isArray(v) && v.length > 0) {
        arrays.push(v);
      } else if (isPureAngularSignal(v)) {
        try {
          const r = v();
          if (Array.isArray(r) && r.length > 0) arrays.push(r);
        } catch (_e) {}
      }
    }
    const visited = new Set();
    for (const arr of arrays) {
      for (const item of arr) {
        if (!item || typeof item !== "object" || visited.has(item)) continue;
        visited.add(item);
        if (item.type && item.type !== "VIDEO") continue;
        const mediaId = String(item.primaryMediaId || (item.history && item.history[0] && item.history[0].id) || item.mediaId || item.id || "");
        if (!mediaId || !uuidV4Re.test(mediaId)) continue;
        const promptParts = [];
        try {
          if (item.prompt) promptParts.push(String(item.prompt));
          if (item.displayName) promptParts.push(String(item.displayName));
          if (Array.isArray(item.history)) {
            for (const h of item.history) {
              if (h && h.prompt) promptParts.push(String(h.prompt));
            }
          }
          if (item.Vb && item.Vb.prompt) promptParts.push(String(item.Vb.prompt));
        } catch (_e) {}
        if (!promptParts.length) continue;
        const foldedPrompt = foldAscii(promptParts.join(" "));
        if (!foldedPrompt || foldedPrompt.length < 12) continue;

        // 1) Check live pendingQueue (newly submitted in this tab: must not be in seenUuids!)
        if (includePendingQueue && pendingQueue.length > 0 && !seenUuids.has(mediaId) && !seenUuids.has(String(item.id || ""))) {
          const qIdx = pendingQueue.findIndex((q) => {
            if (completedJobIds.has(q.jobId)) return false;
            const sn = q.asciiSnippets || (q.uniqueSnippet ? [foldAscii(q.uniqueSnippet)] : []);
            return snippetsMatchAll(sn, foldedPrompt);
          });
          if (qIdx >= 0) {
            const picked = pendingQueue[qIdx];
            const signed = collectSignedVideoUrlFromObj(item) || findDomSignedUrl(mediaId);
            if (signed) {
              reportCompleted(picked.jobId, signed, mediaId);
            } else {
              resolveAndEmitMediaNode(mediaId, picked.jobId, "", false);
            }
            continue;
          }
        }

        // 2) Check serverSubmittedJobs (recovery harvest for submitted jobs on 8788)
        if (serverSubmittedJobs.size > 0) {
          const hit = findMatchingSubmittedJob(foldedPrompt, lastHarvestAccount);
          if (hit && !completedJobIds.has(hit.jobId)) {
            const isActiveInThisTab = pendingQueue.some((q) => q.jobId === hit.jobId);
            if (isActiveInThisTab && (seenUuids.has(mediaId) || seenUuids.has(String(item.id || "")))) {
              continue;
            }
            const signed = collectSignedVideoUrlFromObj(item) || findDomSignedUrl(mediaId);
            if (signed) {
              reportCompleted(hit.jobId, signed, mediaId);
            } else {
              resolveAndEmitMediaNode(mediaId, hit.jobId, "", true);
            }
          }
        }
      }
    }
  }

  function extractUniqueSnippet(prompt) {
    const p = String(prompt || "");
    const speakM = p.match(/speaks? the following text in full:\s*([\s\S]+)/i);
    if (speakM && speakM[1].trim().length >= 8) {
      return normMatchText(speakM[1]).slice(0, 48);
    }
    const syncM = p.match(/accurate lip synchronization:\s*["“«]?([^"”»\n]+)["”»]?/i);
    if (syncM && syncM[1].trim().length >= 8) {
      return normMatchText(syncM[1]).slice(0, 48);
    }
    const dialM = p.match(/DIALOGUE AND TIMING:?\s*([\s\S]{15,240})/i);
    if (dialM && dialM[1].trim().length >= 12) {
      const q = dialM[1].match(/["“«]([^"”»]{8,})["”»]/);
      return normMatchText(q ? q[1] : dialM[1]).slice(0, 48);
    }
    const subjM = p.match(/subject_definitions:\s*([\s\S]{15,140})/i);
    if (subjM) return normMatchText(subjM[1]).slice(-48);
    const perfM = p.match(/PERFORMANCE:?\s*([\s\S]{25,130})/i);
    if (perfM) return normMatchText(perfM[1]).slice(-48);
    const m = p.match(/SUBJECT\s*&\s*ACTION:\s*([\s\S]{15,80})/i) || p.match(/VISUALS\s*&\s*CAMERA:\s*([\s\S]{15,80})/i) || p.match(/CAMERA\s*AND\s*STAGING:?\s*([\s\S]{30,180})/i);
    if (m) return normMatchText(m[1]).slice(-48);
    return normMatchText(p.slice(-70)).slice(0, 48);
  }

  function reportCompleted(jobId, videoUrl, uuid) {
    if (jobId) completedJobIds.add(jobId);
    if (uuid) seenUuids.add(uuid);
    for (const [k, v] of pendingUuidMap.entries()) {
      if (v === jobId || k === uuid) pendingUuidMap.delete(k);
    }
    const qIdx = pendingQueue.findIndex((q) => q.jobId === jobId);
    if (qIdx >= 0) pendingQueue.splice(qIdx, 1);
    window.postMessage({
      type: "THIN_PAGE_REPORT",
      payload: { job_id: jobId, status: "completed", video_url: videoUrl },
    }, location.origin);
  }

  function scanDomForPendingVideos() {
    const videos = Array.from(document.querySelectorAll("video"));
    if (pendingQueue.length === 0 && pendingUuidMap.size === 0) {
      for (const v of videos) {
        const u = v.currentSrc || v.src || "";
        const um = u.match(/\/video\/([a-f0-9-]{8,})/i);
        if (um) seenUuids.add(um[1]);
      }
      return;
    }
    const now = Date.now();
    while (pendingQueue.length && now - pendingQueue[0].ts > 720000) pendingQueue.shift();

    for (const v of videos) {
      const u = v.currentSrc || v.src || "";
      if (!u.includes("/video/") || !u.includes("Signature=")) continue;
      const um = u.match(/\/video\/([a-f0-9-]{8,})/i);
      const uuid = um ? um[1] : "";
      if (!uuid || seenUuids.has(uuid)) continue;

      if (pendingUuidMap.has(uuid)) {
        const jid = pendingUuidMap.get(uuid);
        reportCompleted(jid, u, uuid);
        continue;
      }
      if (pendingQueue.length === 0) continue;

      // Never blindly grab an unmatched <video> even when pendingQueue.length === 1;
      // require the tile text/attributes to match the job's uniqueSnippet.
      const tile = v.closest("flow-video-tile") || v.parentElement;
      const tileText = normMatchText(
        (tile ? tile.innerText : "") +
        " " +
        Array.from((tile || v).querySelectorAll("[aria-label],[title],[alt]"))
          .map((el) => el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "")
          .join(" ")
      );
      let idx = -1;
      if (tileText) {
        idx = pendingQueue.findIndex((q) => q.uniqueSnippet && tileText.includes(q.uniqueSnippet));
      }
      if (idx >= 0) {
        const [picked] = pendingQueue.splice(idx, 1);
        reportCompleted(picked.jobId, u, uuid);
      }
    }
  }

  let domScanTimer = null;
  function scheduleDomScan() {
    if (pendingQueue.length === 0 && pendingUuidMap.size === 0 && serverSubmittedJobs.size === 0) return;
    if (domScanTimer) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      try { scanDomForPendingVideos(); } catch (e) {}
      try { harvestFlowFromPageInst(true); } catch (e) {}
    }, 200);
  }
  setInterval(() => {
    if (!IS_VIDS && (pendingQueue.length > 0 || serverSubmittedJobs.size > 0)) {
      try { harvestFlowFromPageInst(true); } catch (_e) {}
    }
  }, 3000);

  try {
    const mo = new MutationObserver(scheduleDomScan);
    mo.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  } catch (e) {}

  async function parseVideoUrls(text) {
    if (!text) return;
    const decoded = decodeFlowUrlText(text);
    const urlRe = /https:\/\/[^\s"'\\<>]+\/video\/[^\s"'\\<>]+/g;
    const matches = [];
    let m;
    while ((m = urlRe.exec(decoded)) !== null) {
      matches.push({ url: m[0], index: m.index });
    }
    if (matches.length === 0) return;

    // When idle (no pending submissions), just record all existing UUIDs so old videos are never claimed later
    if (pendingQueue.length === 0 && pendingUuidMap.size === 0) {
      for (const item of matches) {
        const um = item.url.match(/\/video\/([a-f0-9-]{8,})/i);
        if (um) seenUuids.add(um[1]);
      }
      return;
    }

    const now = Date.now();
    while (pendingQueue.length && now - pendingQueue[0].ts > 720000) pendingQueue.shift();

    for (const item of matches) {
      let signed = item.url;
      const uuidMatch = signed.match(/\/video\/([a-f0-9-]{8,})/i);
      const uuid = uuidMatch ? uuidMatch[1] : "";
      if (!uuid || seenUuids.has(uuid)) continue;

      if (!signed.includes("Signature=")) {
        const domUrl = findDomSignedUrl(uuid);
        if (domUrl) signed = domUrl;
      }

      if (pendingUuidMap.has(uuid)) {
        if (signed.includes("Signature=")) {
          reportCompleted(pendingUuidMap.get(uuid), signed, uuid);
        }
        continue;
      }
      if (pendingQueue.length === 0) continue;

      const winStart = Math.max(0, item.index - 8000);
      const winEnd = Math.min(decoded.length, item.index + 8000);
      const localWin = normMatchText(decoded.slice(winStart, winEnd));

      let idx = pendingQueue.findIndex((q) => q.uniqueSnippet && localWin.includes(q.uniqueSnippet));
      if (idx < 0) continue;

      const [picked] = pendingQueue.splice(idx, 1);
      if (signed.includes("Signature=")) {
        reportCompleted(picked.jobId, signed, uuid);
      } else {
        // Do not block 8s serially; MutationObserver / DOM scan will report it the instant <video> gets Signature=
        pendingUuidMap.set(uuid, picked.jobId);
        scheduleDomScan();
      }
    }
  }

  function isBracketJson(s) {
    return typeof s === "string" && ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("{") && s.endsWith("}")));
  }

  function findFirstHttpsUrl(obj) {
    if (!obj || typeof obj !== "object") return null;
    for (const c of Object.values(obj)) {
      if (typeof c === "string" && c.startsWith("https://")) return c;
    }
    return null;
  }

  const uuidV4Re = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

  function extractCompletedMediaNodes(node, out = []) {
    if (!Array.isArray(node)) return out;
    const id = node[0];
    if (typeof id === "string" && uuidV4Re.test(id) && (Array.isArray(node[5]) || Array.isArray(node[6]) || Array.isArray(node[7]))) {
      const status = (Array.isArray(node[5]) && Array.isArray(node[5][8])) ? node[5][8][0] : undefined;
      const isVideo = Array.isArray(node[7]);
      const isImage = Array.isArray(node[6]);
      if (isVideo || isImage) {
        const rawUrl = isVideo ? findFirstHttpsUrl(node[7]) : findFirstHttpsUrl(node[6]);
        if (status === 3 || (status == null && rawUrl)) {
          out.push({ id, type: isVideo ? "video" : "image", url: rawUrl });
          return out;
        }
      }
    }
    for (const child of node) {
      if (Array.isArray(child)) extractCompletedMediaNodes(child, out);
    }
    return out;
  }

  function getMediaInstance() {
    try {
      if (window.__thinMediaInst && typeof window.__thinMediaInst.fetch === "function") return window.__thinMediaInst;
    } catch (_e) {}
    const pInst = window.__thinPageInst || window.pageInstance;
    if (pInst && typeof pInst === "object") {
      const isSkipObj = (o) => {
        if (!o || typeof o !== "object") return true;
        try {
          if (o === window || o.window === o || o instanceof Node) return true;
        } catch (_e) {
          return true; // cross-origin Window throws SecurityError
        }
        return false;
      };
      for (const k of Object.keys(pInst)) {
        let t;
        try { t = pInst[k]; } catch (_e) { continue; }
        if (isSkipObj(t)) continue;
        try {
          if (typeof t.fetch === "function" && t.fetch.toString().includes(".mediaId")) {
            return (window.__thinMediaInst = t);
          }
        } catch (_e) {}
        let subKeys;
        try { subKeys = Object.keys(t); } catch (_e) { continue; }
        for (const sk of subKeys) {
          let c;
          try { c = t[sk]; } catch (_e) { continue; }
          if (isSkipObj(c)) continue;
          try {
            if (typeof c.fetch === "function" && c.fetch.toString().includes(".mediaId")) {
              return (window.__thinMediaInst = c);
            }
          } catch (_e) {}
        }
      }
    }
    return null;
  }

  function isSameOriginBatchUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, location.origin);
      return u.origin === location.origin && u.pathname.includes("batchexecute");
    } catch (_e) {
      return false;
    }
  }

  function isAllowedGoogleMediaUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== "https:") return false;
      const h = u.hostname.toLowerCase();
      return (
        h === "googleusercontent.com" || h.endsWith(".googleusercontent.com") ||
        h === "googlevideo.com" || h.endsWith(".googlevideo.com") ||
        h === "google.com" || h.endsWith(".google.com") ||
        h === "gstatic.com" || h.endsWith(".gstatic.com") ||
        h === "labs.google" || h.endsWith(".labs.google")
      );
    } catch (_e) {
      return false;
    }
  }

  function queryRpcAs29s(mediaId) {
    return new Promise((resolve) => {
      try {
        if (!isSameOriginBatchUrl(lastBatchUrl)) {
          resolve();
          return;
        }
        const u = new URL(lastBatchUrl, location.origin);
        u.searchParams.set("rpcids", "as29s");
        const xhr = new XMLHttpRequest();
        xhr.open("POST", u.toString(), true);
        xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");
        xhr.addEventListener("readystatechange", () => {
          if (xhr.readyState === XMLHttpRequest.DONE) resolve();
        });
        const body = new URLSearchParams({
          "f.req": JSON.stringify([[["as29s", JSON.stringify([mediaId]), null, "generic"]]]),
          at: lastBatchAt,
        });
        xhr.send(body.toString());
      } catch (e) {
        resolve();
      }
    });
  }

  async function resolveAndEmitMediaNode(id, jobId, rawUrl, allowSeen = false) {
    if (!id || !jobId || completedJobIds.has(jobId) || resolvingUuids.has(id)) return;
    if (!allowSeen && seenUuids.has(id)) return;
    resolvingUuids.add(id);
    try {
      if (rawUrl && rawUrl.includes("/video/") && rawUrl.includes("Signature=")) {
        reportCompleted(jobId, rawUrl, id);
        return;
      }
      const domDirect = findDomSignedUrl(id);
      if (domDirect) {
        reportCompleted(jobId, domDirect, id);
        return;
      }
      const mInst = getMediaInstance();
      if (mInst) {
        const res = await mInst.fetch({ mediaId: id });
        if (completedJobIds.has(jobId)) return;
        if (res) {
          let foundUrl = collectSignedVideoUrlFromObj(res);
          if (!foundUrl) {
            try {
              const dec = decodeFlowUrlText(JSON.stringify(res));
              const m = dec.match(/https:\/\/[^\s"'\\<>]+\/video\/[^\s"'\\<>]+Signature=[^\s"'\\<>]+/);
              if (m) foundUrl = m[0];
            } catch (_e) {}
          }
          if (foundUrl) {
            reportCompleted(jobId, foundUrl, id);
            return;
          }
        }
      } else if (lastBatchUrl && lastBatchAt) {
        await queryRpcAs29s(id);
        if (completedJobIds.has(jobId)) return;
      }
      if (!completedJobIds.has(jobId) && rawUrl && rawUrl.includes("/video/") && rawUrl.includes("Signature=")) {
        reportCompleted(jobId, rawUrl, id);
      }
    } catch (e) {
    } finally {
      resolvingUuids.delete(id);
    }
  }

  function extractSubmittedUuidsFromFreq(freqStr) {
    if (!freqStr) return;
    let jobId = currentSubmittingJobId;
    if (!jobId && pendingQueue.length > 0) {
      const normFreq = normMatchText(decodeFlowUrlText(freqStr));
      const hit = pendingQueue.find((q) => q.uniqueSnippet && normFreq.includes(q.uniqueSnippet));
      if (hit) jobId = hit.jobId;
    }
    if (!jobId) return;
    const matches = freqStr.match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi);
    if (matches && matches.length) {
      for (const id of matches) {
        if (!seenUuids.has(id) && !pendingUuidMap.has(id)) {
          pendingUuidMap.set(id, jobId);
          submittedByNetJobIds.add(jobId);
        }
      }
    }
  }

  function parseBatchResponseText(rawText) {
    if (!rawText || typeof rawText !== "string") return;
    if (rawText.length < 2500000) {
      capturedResponseTexts.push(rawText);
      if (capturedResponseTexts.length > 16) capturedResponseTexts.shift();
    }
    if (serverSubmittedJobs.size > 0) {
      try { harvestSubmittedFromText(rawText); } catch (_he) {}
    }
    if (pendingQueue.length === 0 && pendingUuidMap.size === 0) {
      // Still record any finished UUIDs when idle so old videos are never misclaimed
      parseVideoUrls(rawText);
      return;
    }
    try {
      for (const line of rawText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!isBracketJson(trimmed)) continue;
        const outer = JSON.parse(trimmed);
        if (!Array.isArray(outer)) continue;
        for (const s of outer) {
          if (Array.isArray(s) && s[0] === "wrb.fr" && typeof s[2] === "string" && isBracketJson(s[2])) {
            const inner = JSON.parse(s[2]);
            let s2Norm = "";
            for (const g of extractCompletedMediaNodes(inner)) {
              if (g.type !== "video" || seenUuids.has(g.id)) continue;
              let jid = pendingUuidMap.get(g.id);
              if (!jid && pendingQueue.length > 0) {
                if (!s2Norm) s2Norm = normMatchText(decodeFlowUrlText(s[2]));
                const hit = pendingQueue.find((q) => q.uniqueSnippet && s2Norm.includes(q.uniqueSnippet));
                if (hit) jid = hit.jobId;
              }
              if (jid) resolveAndEmitMediaNode(g.id, jid, g.url);
            }
          }
        }
      }
    } catch (e) {}
    parseVideoUrls(rawText);
  }

  // Intercept XMLHttpRequest (Google Flow uses XHR for batchexecute!)
  const origXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this._thinUrl = typeof url === "string" ? url : (url instanceof URL ? url.href : String(url || ""));
    return origXhrOpen.apply(this, arguments);
  };
  const origXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    if (typeof body === "string") {
      try {
        const params = new URLSearchParams(body);
        const freq = params.get("f.req");
        const atToken = params.get("at");
        if (this._thinUrl && isSameOriginBatchUrl(this._thinUrl) && atToken) {
          lastBatchUrl = this._thinUrl;
          lastBatchAt = atToken;
        }
        if (freq) extractSubmittedUuidsFromFreq(freq);
        if (this._thinUrl && (this._thinUrl.includes("batchexecute") || this._thinUrl.includes("aisandbox") || this._thinUrl.includes("trpc") || this._thinUrl.includes("labs.google"))) {
          this.addEventListener("readystatechange", () => {
            if (this.readyState === XMLHttpRequest.DONE) {
              parseBatchResponseText(this.responseText);
              sniffCreditsFromResponseText(this.responseText);
            }
          });
        }
      } catch (e) {}
    }
    return origXhrSend.apply(this, arguments);
  };

  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    let matchedSubmitJobId = currentSubmittingJobId || "";
    const url = typeof input === "string" ? input : (input instanceof URL ? input.href : (input?.url || ""));
    try {
      let bodyText = "";
      if (init && typeof init.body === "string") {
        bodyText = init.body;
      } else if (input instanceof Request && input.body) {
        bodyText = await input.clone().text().catch(() => "");
      }
      if (bodyText) {
        if (!matchedSubmitJobId && pendingQueue.length > 0) {
          const bodyNorm = normMatchText(decodeFlowUrlText(bodyText));
          const hit = pendingQueue.find((q) => q.uniqueSnippet && bodyNorm.includes(q.uniqueSnippet));
          if (hit) matchedSubmitJobId = hit.jobId;
        }
        if (matchedSubmitJobId) {
          const reqUuids = bodyText.match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi) || [];
          for (const u of reqUuids) {
            if (!seenUuids.has(u) && !pendingUuidMap.has(u)) {
              pendingUuidMap.set(u, matchedSubmitJobId);
              submittedByNetJobIds.add(matchedSubmitJobId);
            }
          }
        }
      }
    } catch (e) {}

    const resp = await origFetch.apply(this, arguments);
    try {
      if (matchedSubmitJobId) {
        resp.clone().text().then((txt) => {
          const uuids = txt.match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi) || [];
          for (const u of uuids) {
            if (!seenUuids.has(u) && !pendingUuidMap.has(u)) {
              pendingUuidMap.set(u, matchedSubmitJobId);
              submittedByNetJobIds.add(matchedSubmitJobId);
            }
          }
          parseBatchResponseText(txt);
          sniffCreditsFromResponseText(txt);
        }).catch(() => {});
      } else if (url.includes("batchexecute") || url.includes("aisandbox") || url.includes("trpc") || url.includes("labs.google") || url.includes("flow.google.com") || url.includes("credit")) {
        resp.clone().text().then((txt) => {
          parseBatchResponseText(txt);
          sniffCreditsFromResponseText(txt);
        }).catch(() => {});
      }
    } catch (e) {}
    return resp;
  };

  function report(jobId, status, error = "", extra = null) {
    const payload = Object.assign({ job_id: jobId, status, error }, extra && typeof extra === "object" ? extra : {});
    window.postMessage({
      type: "THIN_PAGE_REPORT",
      payload,
    }, location.origin);
  }

  // ==================== FlowCue 对标：MAIN 世界积分与账号邮箱精准探测（v1.2.4 后台防降频） ====================
  let _cachedCreditsMain = null;
  let _cachedCreditsTextMain = "";
  let _cachedEmailMain = "";
  let _lastCreditsProbeAt = 0;
  let _creditsProbingMain = null;

  // 被动网络嗅探：从 Flow 自身接口返回中零点击直接提取剩余积分数字（v1.2.41 支持 batchexecute 转义 JSON 与多字段）
  function sniffCreditsFromResponseText(txt) {
    if (!txt || typeof txt !== "string" || txt.length > 2000000) return;
    try {
      const m =
        txt.match(/\\*"(?:remainingCredits|availableCredits|creditsRemaining|aiCreditsRemaining|creditBalance|totalCreditsRemaining|remainingAiCredits|userCredits)"\\*\s*:\s*\\*"?(\d{1,6})\\*"?\b/i) ||
        txt.match(/\\*"credits"\\*\s*:\s*\\*"?(\d{1,6})\\*"?\b/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!isNaN(n) && n >= 0 && n < 1000000) {
          _cachedCreditsMain = n;
          _cachedCreditsTextMain = `${n} (API)`;
          _lastCreditsProbeAt = Date.now();
        }
      }
    } catch (_e) {}
  }
  const _EXACT_EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}$/;
  const _EMAIL_RE = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;

  function _exactEmailIn(root) {
    if (!root) return "";
    try {
      const nodes = root.querySelectorAll("*");
      for (const el of nodes) {
        if (el.children.length) continue;
        const t = (el.textContent || "").trim();
        if (t.length <= 254 && _EXACT_EMAIL_RE.test(t)) return t.toLowerCase();
      }
    } catch (_e) {}
    return "";
  }

  function _emailFromAttr(raw) {
    if (!raw) return "";
    const paren = raw.match(/[(（<]\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\s*[)）>]/);
    if (paren) return paren[1].toLowerCase();
    const iso = raw.match(/(?:^|[\s:：,，])([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?=$|[\s,，)）])/);
    return iso ? iso[1].toLowerCase() : "";
  }

  function readEmailCheapMain() {
    if (_cachedEmailMain) return _cachedEmailMain;
    try {
      const metaAcct = document.querySelector('meta[name="og-profile-acct"]');
      if (metaAcct && metaAcct.content) {
        const m = _EXACT_EMAIL_RE.test(metaAcct.content.trim()) ? metaAcct.content.trim() : _emailFromAttr(metaAcct.content);
        if (m) return (_cachedEmailMain = m.toLowerCase());
      }
      const panel = document.querySelector("flow-account-panel, .flow-account-panel-overlay, .cdk-overlay-pane, [role='menu'], [role='dialog']");
      const exact = _exactEmailIn(panel);
      if (exact) return (_cachedEmailMain = exact);
      const els = document.querySelectorAll("[aria-label*='@'], [title*='@'], [data-email*='@']");
      for (const el of els) {
        const de = (el.getAttribute("data-email") || "").trim();
        if (_EXACT_EMAIL_RE.test(de)) return (_cachedEmailMain = de.toLowerCase());
        const m = _emailFromAttr(el.getAttribute("aria-label") || el.getAttribute("title") || "");
        if (m) return (_cachedEmailMain = m);
      }
      if (panel) {
        const loose = (panel.textContent || "").match(_EMAIL_RE);
        if (loose) return loose[1].toLowerCase();
      }
    } catch (_e) {}
    return "";
  }

  const CREDIT_EXCLUDE_RE =
    /will\s+use|will\s+cost|per\s+video|per\s+image|cost\s+per|consumir|消耗|花[费費]|需[要]?用|每次|사용합니다|필요|потребу|이\s*작업|を消費|verbraucht|utilisera/i;
  const CREDIT_KEYWORD_RE =
    /(?:ai\s*credits?|credits?|points?|cr[eé]ditos?|cr[eé]dits?|crediti|puntos?|pontos?|点数|點數|积分|積分|크레딧|포인트|クレジット|ポイント|guthaben|kredyt|środk|punkt[e]?|tegoed|кредит|балл|kredi|t[íi]n\s*d[ụu]ng)/i;

  function parseCreditNumberMain(str) {
    if (!str) return null;
    const raw = String(str).replace(/\u00a0/g, " ").trim();
    if (!raw || raw.includes("@") || raw.length > 80) return null;
    if (CREDIT_EXCLUDE_RE.test(raw)) return null;
    // 剔除日期、时间、版本号、百分比，防止误抓
    const scrubbed = raw
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ")
      .replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
      .replace(/\b\d+(?:\.\d+)?%/g, " ")
      .replace(/\bv\d+(?:\.\d+)*\b/gi, " ")
      .replace(/,/g, "");
    const m = scrubbed.match(/^\s*(\d{1,6})\s*$/);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    return !isNaN(n) && n >= 0 && n <= 200000 ? n : null;
  }

  function extractCreditWithKeywordMain(str) {
    if (!str) return null;
    const raw = String(str).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    if (!raw || raw.includes("@") || raw.length > 160) return null;
    if (CREDIT_EXCLUDE_RE.test(raw)) return null;
    if (!CREDIT_KEYWORD_RE.test(raw)) return null;
    const scrubbed = raw
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ")
      .replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
      .replace(/\b\d+(?:\.\d+)?%/g, " ")
      .replace(/\bv\d+(?:\.\d+)*\b/gi, " ")
      .replace(/,/g, "");
    // 优先匹配紧贴积分关键词的数字（支持 "50 个 Google Flow 点数" / "380 點 Google Flow 點數" / "127 Google Flow credits" / "Google Flow 크레딧 324개"）
    const kw =
      "(?:ai\\s*credits?|credits?|points?|cr[eé]ditos?|cr[eé]dits?|crediti|puntos?|pontos?|点数|點數|积分|積分|크레딧|포인트|クレジット|ポイント|guthaben|kredyt|środk|punkt[e]?|tegoed|кредит|балл|kredi|t[íi]n\\s*d[ụu]ng)";
    let m =
      scrubbed.match(new RegExp(`(\\d{1,6})\\s*(?:个|個|点|點|개|件)?\\s*(?:google\\s+)?(?:flow\\s+)?(?:ai\\s+)?${kw}`, "i")) ||
      scrubbed.match(new RegExp(`(\\d{1,6})\\s*${kw}`, "i")) ||
      scrubbed.match(new RegExp(`${kw}\\s*[:：\\-]?\\s*(\\d{1,6})`, "i"));
    if (!m) return null;
    const n = parseInt(m[1], 10);
    return !isNaN(n) && n >= 0 && n <= 200000 ? n : null;
  }

  function readVidsSecondsFromDomMain() {
    try {
      const root =
        document.querySelector(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarviewContainer, [class*='Videogensidebar'], [class*='Videogencreationview']") ||
        document.body;
      if (!root) return null;
      const txt = (root.innerText || "").replace(/\s+/g, " ");
      let m =
        txt.match(/(?:剩余|剩餘|还剩|還剩|남은|remaining|left)[^0-9]{0,12}(\d{1,4})\s*(?:秒|초|sec|seconds|\bs\b)/i) ||
        txt.match(/(\d{1,4})\s*(?:秒|초|sec|seconds)\s*(?:可用|剩余|剩餘|남음|남은|사용 가능|left|remaining)/i) ||
        txt.match(/(\d{1,4})\s*\/\s*(?:500|2500|2,500|60)\s*(?:秒|초|sec|seconds|\bs\b)?/i);
      if (m) {
        const s = parseInt(m[1], 10);
        if (!isNaN(s) && s >= 0 && s <= 5000) return { credits: s, creditsText: `${s} 秒 (Vids)` };
      }
    } catch (_e) {}
    return { credits: null, creditsText: "Vids 秒数模式" };
  }

  function readPointsFromDomMain() {
    if (IS_VIDS) return readVidsSecondsFromDomMain();
    try {
      const span = document.querySelector("span.credits-count, [class*='credits-count'], [class*='credit-count'], [data-testid*='credit' i]");
      if (span) {
        const txt = (span.textContent || "").trim();
        const n = parseCreditNumberMain(txt) ?? extractCreditWithKeywordMain(txt);
        if (n !== null) return { credits: n, creditsText: txt };
      }
      const link = document.querySelector("a.credits-link, a[href*='flow_ai_credits_page'], a[href*='credits']");
      if (link) {
        const txt = (link.textContent || "").trim();
        const n = parseCreditNumberMain(txt) ?? extractCreditWithKeywordMain(txt);
        if (n !== null) return { credits: n, creditsText: txt };
      }
      // 仅在账号面板 / 弹窗 / 菜单内扫描紧贴积分语义词的数字，绝不扫描 header/nav 或猜测无关键词行
      const containers = document.querySelectorAll(
        "flow-account-panel, .flow-account-panel-overlay, .cdk-overlay-pane, [role='menu'], [role='dialog'], [role='tooltip'], mat-menu-panel, .mat-mdc-menu-panel, [class*='account-panel']"
      );
      for (const panel of containers) {
        for (const el of panel.querySelectorAll("span, div, a, p, button")) {
          if (el.children.length > 4) continue;
          const t = (el.textContent || "").trim();
          if (!t || t.length > 100) continue;
          const n = extractCreditWithKeywordMain(t);
          if (n !== null) return { credits: n, creditsText: t };
          if (el.parentElement) {
            const pt = (el.parentElement.textContent || "").trim();
            if (pt.length <= 100 && CREDIT_KEYWORD_RE.test(t)) {
              const pn = extractCreditWithKeywordMain(pt);
              if (pn !== null) return { credits: pn, creditsText: pt.slice(0, 60) };
            }
          }
        }
        // [v1.2.72] 兜底扫描整个面板 innerText（先剔除邮箱，不限 100 字符），彻底修复 "50 个 Google Flow 点数" 因父容器混入邮箱或超长而漏读
        const panelClean = (panel.innerText || "")
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ")
          .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ")
          .replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
          .replace(/,/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (panelClean && !CREDIT_EXCLUDE_RE.test(panelClean)) {
          const kwFull =
            "(?:ai\\s*credits?|credits?|points?|cr[eé]ditos?|cr[eé]dits?|crediti|puntos?|pontos?|点数|點數|积分|積分|크레딧|포인트|クレジット|ポイント|guthaben|kredyt|środk|punkt[e]?|tegoed|кредит|балл|kredi|t[íi]n\\s*d[ụu]ng)";
          const pm = panelClean.match(
            new RegExp(`(\\d{1,6})\\s*(?:个|個|点|點|개|件)?\\s*(?:google\\s+)?(?:flow\\s+)?(?:ai\\s+)?${kwFull}`, "i")
          );
          if (pm) {
            const pn = parseInt(pm[1], 10);
            if (!isNaN(pn) && pn >= 0 && pn <= 200000) {
              return { credits: pn, creditsText: pm[0].slice(0, 60) };
            }
          }
        }
      }
    } catch (_e) {}
    return null;
  }

  function _findAvatarButtonMain() {
    const direct =
      document.querySelector('div.header-user-button[role="button"]') ||
      document.querySelector("div.header-user-button") ||
      document.querySelector('[aria-label="账号详情"], [aria-label="帳戶詳細資料"], [aria-label*="账号"], [aria-label*="帳戶"], [aria-label*="帳號"], [aria-label*="Account" i], [aria-label*="Google Account" i], [aria-label*="profile" i], [aria-label*="계정"], [aria-label*="프로필"], [aria-label*="アカウント"], [aria-label*="Cuenta" i], [aria-label*="Compte" i], [aria-label*="Konto" i], [aria-label*="Conta" i], [aria-label*="Аккаунт" i]') ||
      document.querySelector('flow-header-user-icon [role="button"], flow-header-user-icon button, flow-header-user-icon img.avatar') ||
      document.querySelector('header [aria-label*="@"], nav [aria-label*="@"], header [title*="@"]') ||
      document.querySelector('button img[src*="googleusercontent.com"], [role="button"] img[src*="googleusercontent.com"]')?.closest('button, [role="button"]') ||
      null;
    if (direct) return direct.closest?.('button, [role="button"], a') || direct;
    const vw = window.innerWidth || 1000;
    const headerImgs = Array.from(document.querySelectorAll('header img, nav img, [class*="header"] img, img[src*="googleusercontent.com"]')).filter((im) => {
      const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
      return r && r.width >= 20 && r.width <= 64 && r.height >= 20 && r.height <= 64 && r.top < 120 && r.left > vw * 0.55;
    });
    if (headerImgs.length) return headerImgs[headerImgs.length - 1].closest('button, [role="button"], a') || headerImgs[headerImgs.length - 1];
    // 兜底：右上角圆形单字母头像按钮
    const topRightBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
      const r = b.getBoundingClientRect ? b.getBoundingClientRect() : null;
      return r && r.width >= 24 && r.width <= 60 && r.height >= 24 && r.height <= 60 && r.top >= 0 && r.top < 90 && r.right > vw - 140;
    });
    if (topRightBtns.length) return topRightBtns[topRightBtns.length - 1];
    return null;
  }

  async function probeFlowCreditsMain(allowAvatarClick, force = false) {
    if (IS_VIDS) {
      const em = readEmailCheapMain();
      const vres = readVidsSecondsFromDomMain();
      return { credits: vres.credits, email: em, creditsText: vres.creditsText };
    }
    // [v1.2.72] 只要面板已打开，跳过 3s 缓存直接重读真实 DOM 数字
    const panelAlreadyOpen = readPointsFromDomMain();
    if (panelAlreadyOpen && panelAlreadyOpen.credits !== null && panelAlreadyOpen.credits !== undefined) {
      _cachedCreditsMain = panelAlreadyOpen.credits;
      _cachedCreditsTextMain = panelAlreadyOpen.creditsText || "";
      _lastCreditsProbeAt = Date.now();
      return { credits: _cachedCreditsMain, email: _cachedEmailMain || readEmailCheapMain(), creditsText: _cachedCreditsTextMain };
    }
    if (!force && Date.now() - _lastCreditsProbeAt < 3000 && _cachedCreditsMain !== null) {
      return { credits: _cachedCreditsMain, email: _cachedEmailMain || readEmailCheapMain(), creditsText: _cachedCreditsTextMain || "" };
    }
    if (_creditsProbingMain) return _creditsProbingMain;
    _creditsProbingMain = (async () => {
      try {
        let res = force ? null : readPointsFromDomMain();
        let email = readEmailCheapMain();
        let diagText = "";
        if (!res && allowAvatarClick) {
          // 若账号面板之前仍处于展开态，先关掉再重开以触发 Angular 重新拉取最新积分 RPC
          const preOpen = document.querySelector("flow-account-panel, .flow-account-panel-overlay");
          if (preOpen) {
            const preCloser =
              document.querySelector("flow-account-panel button.close-button") ||
              document.querySelector(".cdk-overlay-backdrop");
            try { if (preCloser) preCloser.click(); } catch (_pc) {}
            await new Promise((r) => setTimeout(r, 180));
          }
          const avatarBtn = _findAvatarButtonMain();
          if (!avatarBtn) {
            diagText = "v1.2.47:未找到头像按钮";
          } else {
            // 强制刷新时记录旧积分，面板刚弹开若先渲染出旧缓存数字，最多等待 1.5s 让 Angular 异步 RPC 返回扣费后的新积分
            const prevCred = force && _cachedCreditsMain !== null ? Number(_cachedCreditsMain) : null;
            res = await new Promise((resolve) => {
              let settled = false;
              let obs = null;
              let fallbackTimer = null;
              let staleGraceTimer = null;
              let latestHit = null;
              const finish = (found) => {
                if (settled) return;
                settled = true;
                try { if (obs) obs.disconnect(); } catch (_e) {}
                if (fallbackTimer) clearTimeout(fallbackTimer);
                if (staleGraceTimer) clearTimeout(staleGraceTimer);
                resolve(found || latestHit || null);
              };
              const checkNow = () => {
                const hit = readPointsFromDomMain();
                if (!email) {
                  const panel = document.querySelector("flow-account-panel, .flow-account-panel-overlay, .cdk-overlay-pane, [role='menu'], [role='dialog']");
                  const ex = _exactEmailIn(panel);
                  if (ex) { _cachedEmailMain = ex; email = ex; }
                }
                if (hit) {
                  latestHit = hit;
                  if (prevCred === null || Number(hit.credits) !== prevCred) {
                    finish(hit);
                  } else if (!staleGraceTimer) {
                    // 读到与旧缓存相同的数字：给 Angular 1.5s 异步刷新窗口，若期间数字变了会立刻提前结束
                    staleGraceTimer = setTimeout(() => {
                      checkNow();
                      finish(latestHit);
                    }, 1500);
                  }
                }
              };
              try {
                obs = new MutationObserver(checkNow);
                obs.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
              } catch (_e) {}
              try {
                avatarBtn.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
                avatarBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
                avatarBtn.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true }));
                avatarBtn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
                avatarBtn.click();
              } catch (_e) {
                avatarBtn.click();
              }
              checkNow();
              // 后台标签页最多等待 3.8 秒（期间 MutationObserver 实时微任务触发，不受 1s 定时器降频影响）
              fallbackTimer = setTimeout(() => {
                checkNow();
                finish(latestHit);
              }, 3800);
            });
            if (!res) {
              const pEl = document.querySelector("flow-account-panel, .flow-account-panel-overlay, .cdk-overlay-pane, [role='menu'], [role='dialog']");
              const pSnip = pEl ? (pEl.innerText || "").replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, "***").replace(/\s+/g, " ").trim().slice(0, 60) : "no-panel";
              diagText = `v1.2.41:面板未读到积分(${pSnip})`;
            }
            const closer =
              document.querySelector("flow-account-panel button.close-button") ||
              document.querySelector(".cdk-overlay-backdrop");
            if (closer) closer.click();
            else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        }
        if (res && res.credits !== null && res.credits !== undefined) {
          _cachedCreditsMain = res.credits;
          _cachedCreditsTextMain = res.creditsText || "";
          _lastCreditsProbeAt = Date.now();
        } else if (Date.now() - _lastCreditsProbeAt > 90000) {
          // 超过 90 秒仍未读到真实 DOM 积分时，诚实清空旧缓存，绝不拿过期假值冒充实时余额
          _cachedCreditsMain = null;
          _cachedCreditsTextMain = "";
        }
        if (!email) email = readEmailCheapMain();
        return {
          credits: _cachedCreditsMain,
          email: _cachedEmailMain || email || "",
          creditsText: res ? res.creditsText : (_cachedCreditsTextMain || diagText),
        };
      } catch (_e) {
        return { credits: _cachedCreditsMain, email: _cachedEmailMain || "", creditsText: _cachedCreditsTextMain || (`v1.2.41:err(${String(_e).slice(0, 40)})`) };
      } finally {
        _creditsProbingMain = null;
      }
    })();
    return _creditsProbingMain;
  }

  window.addEventListener("message", async (ev) => {
    if (ev.source !== window || ev.origin !== location.origin || !ev.data) return;
    if (ev.data.type === "THIN_SCHEDULE_PAGE_RELOAD") {
      const delayMs = Math.max(800, Math.min(8000, Number(ev.data.delayMs || 1800)));
      if (!window.__thinScheduledPageReload) {
        window.__thinScheduledPageReload = true;
        setTimeout(() => {
          try { location.reload(); } catch (_re) {}
        }, delayMs);
      }
      return;
    }
    if (ev.data.type === "THIN_UPLOAD_IMAGES") {
      const imgs = Array.isArray(ev.data.images) ? ev.data.images : [];
      const token = ev.data.token || "";
      const pInst = window.__thinPageInst || window.pageInstance;
      let uploaded = 0;
      let failed = 0;
      if (pInst && !window.__thinFlowUploadFn) {
        for (const o of Object.keys(pInst)) {
          const fn = pInst[o];
          if (typeof fn === "function" && fn.length === 0) {
            try {
              const code = fn.toString();
              if (code.includes("mutate") || code.includes("clipboard") || code.includes("writeText") || code.includes("share")) continue;
              const s = fn();
              if (s && s.source && s.accept) {
                const protoKeys = Reflect.ownKeys(Object.getPrototypeOf(s));
                for (const pk of protoKeys) {
                  if (pk === "constructor") continue;
                  const ufn = s[pk];
                  if (typeof ufn === "function" && ufn.toString().includes("Failed to upload media")) {
                    window.__thinFlowUploadFn = (files) => pInst[o]()[pk](files);
                    break;
                  }
                }
                if (window.__thinFlowUploadFn) break;
              }
            } catch (_e) {}
          }
        }
      }
      // 兜底：若内部直传方法不存在或调用报错，自动回退 DOM 劫持静默上传（支持单/多文件、韩/中/英/日/西按钮及拖拽）
      const domUploadFilesBatch = async (files) => {
        if (!files || !files.length) return false;
        const feedSingleOrBatch = async (fileChunk) => {
          const dt = new DataTransfer();
          for (const f of fileChunk) dt.items.add(f);
          pendingAutoUploadDt = dt;
          try {
            // 1) 若页面已有现成 file input，直接静默灌入
            const existingInps = Array.from(document.querySelectorAll('input[type="file"][accept*="image"], input[type="file"]'));
            if (existingInps.length) {
              const el = existingInps[0];
              if (!el.multiple && fileChunk.length > 1) {
                pendingAutoUploadDt = null;
                for (const singleF of fileChunk) {
                  const sdt = new DataTransfer();
                  sdt.items.add(singleF);
                  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set;
                  if (setter) setter.call(el, sdt.files);
                  else el.files = sdt.files;
                  el.dispatchEvent(new Event("input", { bubbles: true }));
                  el.dispatchEvent(new Event("change", { bubbles: true }));
                  await new Promise((r) => setTimeout(r, 450));
                }
                return true;
              }
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set;
              if (setter) setter.call(el, dt.files);
              else el.files = dt.files;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              pendingAutoUploadDt = null;
              return true;
            }
            // 2) 寻找页面或“开始/시작/Start”选图浮层内的上传按钮并静默触发劫持
            const findUploadBtnIn = (root) => Array.from((root || document).querySelectorAll('button, [role="menuitem"], [role="button"]')).find((b) => {
              const lbl = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
              return !/集合|collection|folder|文件夹/i.test(lbl) && /上传|上傳|upload|업로드|アップロード|subir|device|computer|本地/i.test(lbl);
            });
            let upBtn = findUploadBtnIn(document);
            if (!upBtn) {
              const boxNow = document.querySelector("flow-prompt-box");
              const startBtn = boxNow ? Array.from(boxNow.querySelectorAll('button, [role="button"]')).find((b) => {
                const t = `${b.getAttribute("aria-label") || ""} ${(b.innerText || "").trim()}`.trim();
                return /^(开始|首帧|start|first\s*frame|시작|開始|inicio)$/i.test(t);
              }) : null;
              if (startBtn) {
                startBtn.click();
                await new Promise((r) => setTimeout(r, 700));
                upBtn = findUploadBtnIn(document);
              }
            }
            if (upBtn) {
              upBtn.click();
              for (let w = 0; w < 12 && pendingAutoUploadDt; w++) {
                await new Promise((r) => setTimeout(r, 150));
              }
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              if (!pendingAutoUploadDt) return true;
            }
            // 3) 兜底拖拽到主区域
            const dropTarget = document.querySelector("flow-prompt-box") || document.querySelector("main") || document.body;
            if (dropTarget) {
              for (const evtName of ["dragenter", "dragover", "drop"]) {
                try { dropTarget.dispatchEvent(new DragEvent(evtName, { bubbles: true, cancelable: true, dataTransfer: dt })); } catch (_de) {}
              }
              pendingAutoUploadDt = null;
              return true;
            }
            return false;
          } finally {
            pendingAutoUploadDt = null;
          }
        };
        return await feedSingleOrBatch(files);
      };

      const builtFiles = [];
      for (const im of imgs) {
        if (!im.b64) { failed++; continue; }
        let file = null;
        try {
          const bin = atob(im.b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          const safeName = (im.mime === "image/jpeg" && /\.(png|webp)$/i.test(im.name || ""))
            ? String(im.name).replace(/\.(png|webp)$/i, ".jpg")
            : im.name;
          const fname = im.hash ? `vf_${im.hash}_${safeName}` : safeName;
          file = new File([arr], fname, { type: im.mime || "image/jpeg" });
        } catch (_fe) {
          failed++;
          continue;
        }
        if (window.__thinFlowUploadFn) {
          try {
            await window.__thinFlowUploadFn([file]);
            uploaded++;
            await new Promise((r) => setTimeout(r, 800));
          } catch (_ue) {
            // 内部直传失败时清空句柄并回退 DOM 上传，不再白白判失败
            window.__thinFlowUploadFn = null;
            builtFiles.push(file);
          }
        } else {
          builtFiles.push(file);
        }
      }
      if (builtFiles.length > 0) {
        const okDom = await domUploadFilesBatch(builtFiles);
        if (okDom) uploaded += builtFiles.length;
        else failed += builtFiles.length;
      }
      window.postMessage({ type: "THIN_UPLOAD_IMAGES_DONE", token, uploaded, failed }, location.origin);
      return;
    }
    if (ev.data.type === "THIN_SCAN_DOM") {
      try {
        if (IS_VIDS) scanVidsDomForVideos();
        else scanDomForPendingVideos();
      } catch (e) {}
      return;
    }
    if (ev.data.type === "THIN_HARVEST_VIDS") {
      try {
        if (IS_VIDS) harvestVidsByPromptMatch(ev.data.items || []);
      } catch (e) {}
      return;
    }
    if (ev.data.type === "THIN_HARVEST_FLOW_JOBS") {
      try {
        if (!IS_VIDS) {
          lastHarvestAccount = String(ev.data.myAccount || "").toLowerCase();
          const list = Array.isArray(ev.data.items) ? ev.data.items : [];
          const activeIds = new Set();
          for (const it of list) {
            if (!it || !it.job_id || !it.prompt) continue;
            activeIds.add(it.job_id);
            if (!completedJobIds.has(it.job_id)) {
              serverSubmittedJobs.set(it.job_id, {
                jobId: it.job_id,
                clipName: it.clip_name || "",
                snippets: extractAsciiDialogueSnippets(it.prompt),
                account: String(it.account || "").toLowerCase(),
              });
            }
          }
          for (const k of Array.from(serverSubmittedJobs.keys())) {
            if (!activeIds.has(k) || completedJobIds.has(k)) serverSubmittedJobs.delete(k);
          }
          for (const txt of capturedResponseTexts) {
            harvestSubmittedFromText(txt);
          }
          harvestFlowFromPageInst();
          scanDomForPendingVideos();
        }
      } catch (_e) {}
      return;
    }
    if (ev.data.type === "THIN_PROBE_CREDITS") {
      const reqId = ev.data.requestId || "";
      const allowClick = !!ev.data.allowAvatarClick;
      const force = !!ev.data.force;
      try {
        const res = await probeFlowCreditsMain(allowClick, force);
        window.postMessage({ type: "THIN_CREDITS_RESULT", requestId: reqId, ...res }, location.origin);
      } catch (_e) {
        window.postMessage({ type: "THIN_CREDITS_RESULT", requestId: reqId, credits: null, email: "", creditsText: "" }, location.origin);
      }
      return;
    }
    if (ev.data.type !== "THIN_HARVEST_UUIDS") return;
    const list = ev.data.items || [];
    for (const item of list) {
      if (!item || !item.job_id || !item.uuid) continue;
      const domUrl = findDomSignedUrl(item.uuid);
      if (domUrl) {
        window.postMessage({
          type: "THIN_PAGE_REPORT",
          payload: { job_id: item.job_id, status: "completed", video_url: domUrl },
        }, location.origin);
      }
    }
  });

  // ==================== Google Vids DOM 自动化引擎 ====================
  const vidsPendingJobs = [];
  const vidsHarvestedUrls = new Set();
  const vidsHarvestingJobs = new Set();
  const vidsPolicyFailedIds = new Set();

  const vidsDelay = (ms) => new Promise((r) => setTimeout(r, ms));
  const vidsClick = (el) => {
    if (!el) return;
    try {
      const r = el.getBoundingClientRect();
      const cx = r.width > 0 ? Math.round(r.left + r.width / 2) : 0;
      const cy = r.height > 0 ? Math.round(r.top + r.height / 2) : 0;
      if (typeof PointerEvent !== "undefined") {
        el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 1 }));
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 0 }));
      }
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
      el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
      el.click();
    } catch (_e) {}
  };

  async function ensureVidsSidebarAndAnimateTab(useCreateTab = false) {
    const welcome = document.querySelector('#insertabletemplates-dialog-notforstyling[role="dialog"]');
    if (welcome && welcome.offsetParent !== null && getComputedStyle(welcome).display !== "none") {
      const entry = welcome.querySelector("button.appsDocsGettingStartedEntryPointSelectionViewButton.videogen");
      if (entry) vidsClick(entry);
      else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      await vidsDelay(600);
    }
    const isOpen = () => {
      const sb = document.querySelector(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarSidebarContent, .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet");
      return !!(sb && sb.offsetParent !== null && sb.getBoundingClientRect().width > 100);
    };
    if (!isOpen()) {
      const rail = document.getElementById("content-library-rail-video-generation-element") ||
        document.querySelector(
          '[aria-label="生成 AI 视频片段"], [aria-label="產生 AI 影片片段"], [aria-label*="AI 视频"], [aria-label*="AI 影片"], ' +
          '[aria-label*="AI 동영상"], [aria-label*="AI 비디오"], [aria-label*="동영상 생성"], [aria-label*="AI video" i], ' +
          '[aria-label*="video con IA" i], [aria-label*="wideo AI" i], [aria-label*="Veo" i], [data-tooltip*="AI video" i], [data-tooltip*="AI 视频"], [data-tooltip*="AI 影片"]'
        );
      if (rail) {
        vidsClick(rail);
        for (let w = 0; w < 12 && !isOpen(); w++) await vidsDelay(400);
      }
    }
    const tabRe = useCreateTab
      ? /(创建|建立|만들기|생성|Create|Crear|Utwórz|Créer|Erstellen)/i
      : /(添加动画|加入動畫|新增動畫|加上動畫|動畫|动画|애니메이션|이미지|Animate|Add animation|Image|Animar|Animuj|Animer)/i;
    let targetTab = null;
    for (let w = 0; w < 8 && !targetTab; w++) {
      const tabs = Array.from(document.querySelectorAll('button.collapsiblePromptBoxTabButton[role="tab"], button.collapsiblePromptBoxTabButton, .collapsiblePromptBoxContainerWithTabs button[role="tab"]'));
      targetTab = tabs.find((b) => tabRe.test(b.textContent || "") || tabRe.test(b.getAttribute("aria-label") || "")) || (useCreateTab ? tabs[0] : (tabs.length >= 2 ? tabs[1] : null));
      if (!targetTab) await vidsDelay(350);
    }
    if (targetTab && targetTab.getAttribute("aria-selected") !== "true") {
      vidsClick(targetTab);
      await vidsDelay(450);
    }
  }

  async function ensureVidsPromptBoxExpanded() {
    for (let i = 0; i < 6; i++) {
      const container = document.querySelector(".collapsiblePromptBoxContainerWithTabs");
      const toggleBtn = document.querySelector("button.collapsiblePromptBoxToggleExpansionButton");
      const genBtn = document.querySelector("button.collapsiblePromptBoxGenerateButton");
      const genVis = !!(genBtn && genBtn.offsetParent !== null && genBtn.getBoundingClientRect().height > 0);
      const isExp = container ? container.classList.contains("collapsiblePromptBoxContainerWithTabsExpanded") : true;
      const lbl = toggleBtn ? (toggleBtn.getAttribute("aria-label") || "").trim() : "";
      if (isExp && genVis && !/^(展开|展開|펼치기|확장|Expand)$/i.test(lbl)) return true;
      if (toggleBtn && toggleBtn.offsetParent !== null) {
        vidsClick(toggleBtn);
        await vidsDelay(450);
      } else if (container) {
        vidsClick(container);
        await vidsDelay(450);
      } else {
        await vidsDelay(350);
      }
    }
    return true;
  }

  async function expandAndClearVidsPromptBox() {
    await ensureVidsPromptBoxExpanded();
    await vidsDelay(200);
    const clearRe = /(清除|清空|지우기|초기화|Clear)/i;
    const clearBtn = document.querySelector("button.promptTextAreaMenuBarClearLabel") ||
      Array.from(document.querySelectorAll(".promptTextAreaMenuBarRightActions button, .promptTextAreaMenuBarV2Container button"))
        .find((b) => clearRe.test((b.textContent || "").trim()) || clearRe.test(b.getAttribute("data-tooltip") || "") || clearRe.test(b.getAttribute("aria-label") || ""));
    if (clearBtn && clearBtn.offsetParent !== null && !clearBtn.disabled && clearBtn.getAttribute("aria-disabled") !== "true") {
      vidsClick(clearBtn);
      await vidsDelay(450);
    }
    await clearVidsPreview();
    const editor = document.querySelector("div.promptTextAreaPromptRichTextInputInternal[contenteditable='true'], [jsname='ZeIRi'][role='textbox']");
    if (editor && (editor.textContent || "").trim().length > 0) {
      try {
        editor.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand("delete", false, null);
      } catch (_e) {}
      if ((editor.textContent || "").trim().length > 0) editor.textContent = "";
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
      await vidsDelay(200);
    }
  }

  async function syncVidsSettings(wantSeconds, isLandscape = false) {
    await ensureVidsPromptBoxExpanded();
    const settingsBtnSel =
      "button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonGenerationSettingsButton, " +
      "button[aria-label^='生成设置'], button[aria-label^='生成設定'], button[aria-label^='產生設定'], " +
      "button[aria-label^='생성 설정'], button[aria-label*='생성 설정'], button[aria-label^='Generation settings' i], " +
      "button[aria-label*='Configuración de generación' i], button[aria-label*='Ustawienia generowania' i]";
    let settingsBtn = null;
    for (let w = 0; w < 8 && !settingsBtn; w++) {
      settingsBtn = document.querySelector(settingsBtnSel);
      if (!settingsBtn) await vidsDelay(250);
    }
    if (!settingsBtn) {
      throw new Error(`画幅门禁拦截：Google Vids 未找到生成设置按钮，无法确认 ${isLandscape ? "16:9 横屏" : "9:16 竖屏"}，已中止提交`);
    }
    const targetSec = Math.min(15, Math.max(3, Math.round(Number(wantSeconds) || 8)));
    const readSettingsSummary = () => {
      const b = document.querySelector(settingsBtnSel) || settingsBtn;
      return ((b?.getAttribute("aria-label") || "") + " " + (b?.getAttribute("data-tooltip") || "") + " " + (b?.textContent || "")).trim();
    };
    const summary = readSettingsSummary();
    const aspectRe = isLandscape
      ? /(横屏|橫屏|横向|橫向|가로|16:9|Landscape|Horizontal|Widescreen|Poziom|Paysage|Querformat)/i
      : /(竖屏|豎屏|直向|直式|세로|9:16|Portrait|Vertical|Pion|Hochformat)/i;
    const aspectOk = aspectRe.test(summary);
    const resOk = summary.includes("720p");
    const durOk = new RegExp(`(?:^|[^\\d.])${targetSec}\\s*(?:秒|초|s|sec|seconds|seg|sek)(?:\\D|$)`, "i").test(summary);
    if (aspectOk && resOk && durOk) return;

    vidsClick(settingsBtn);
    let popover = null;
    for (let w = 0; w < 15; w++) {
      await vidsDelay(120);
      const cand = document.querySelector(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonPopoverContainer");
      if (cand && cand.offsetParent !== null && cand.getBoundingClientRect().width > 100) {
        popover = cand;
        break;
      }
    }
    await vidsDelay(220);
    if (popover) {
      const aspectBtns = Array.from(popover.querySelectorAll("button[role='radio'], [role='radio']"));
      const describeBtn = (b) =>
        ((b.textContent || "") + " " + (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-tooltip") || "") + " " + (b.getAttribute("title") || "")).trim();
      let targetAspectBtn = aspectBtns.find((b) => aspectRe.test(describeBtn(b)));
      if (!targetAspectBtn && aspectBtns.length === 2) {
        // Google Vids 两个比例单选按钮固定顺序为 [16:9 横屏, 9:16 竖屏]
        targetAspectBtn = isLandscape ? aspectBtns[0] : aspectBtns[1];
      }
      if (targetAspectBtn) {
        for (let aTry = 0; aTry < 3; aTry++) {
          if (targetAspectBtn.getAttribute("aria-checked") === "true") break;
          vidsClick(targetAspectBtn);
          await vidsDelay(260);
          if (targetAspectBtn.getAttribute("aria-checked") !== "true") {
            try { targetAspectBtn.click(); } catch (_e) {}
            await vidsDelay(260);
          }
        }
      }
      const resSec = popover.querySelector(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonResolutionSection");
      if (resSec) {
        const resDrop = resSec.querySelector("button");
        if (resDrop && !(resDrop.textContent || "").includes("720p")) {
          vidsClick(resDrop);
          await vidsDelay(300);
          const item720 = Array.from(document.querySelectorAll("li[role='menuitemradio'], [role='menuitemradio']")).find((li) => (li.textContent || "").includes("720p"));
          if (item720) {
            vidsClick(item720);
            await vidsDelay(350);
          }
        }
      }
      const slider = popover.querySelector("input.javascriptMaterialdesignGm3WizSlider-slider__input[type='range'], input[type='range']");
      if (slider) {
        const min = Number(slider.getAttribute("min") ?? slider.min ?? 3) || 3;
        const max = Number(slider.getAttribute("max") ?? slider.max ?? 15) || 15;
        const clamped = Math.min(max, Math.max(min, targetSec));
        try {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (setter) setter.call(slider, String(clamped));
          else slider.value = String(clamped);
          slider.dispatchEvent(new Event("input", { bubbles: true }));
          slider.dispatchEvent(new Event("change", { bubbles: true }));
        } catch (_e) {}
        await vidsDelay(150);
        // 同步通过轨道坐标点击确保 Wiz 滑块生效
        const sRoot = slider.closest(".javascriptMaterialdesignGm3WizSlider-slider") || slider.parentElement;
        if (sRoot && max > min) {
          const rect = sRoot.getBoundingClientRect();
          if (rect.width > 40) {
            const pct = (clamped - min) / (max - min);
            const x = Math.round(rect.left + 10 + pct * (rect.width - 20));
            const y = Math.round(rect.top + rect.height / 2);
            sRoot.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1 }));
            sRoot.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 0 }));
            sRoot.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 }));
            sRoot.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 0 }));
          }
        }
        await vidsDelay(200);
      }
    }
    // 优先按 Escape / 再次点击设置按钮关闭浮层，避免误点已选中 Tab 导致输入框收起
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    await vidsDelay(220);
    const popStill = document.querySelector(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonPopoverContainer");
    if (popStill && popStill.offsetParent !== null && popStill.getBoundingClientRect().width > 100) {
      const sbNow = document.querySelector(settingsBtnSel);
      if (sbNow) vidsClick(sbNow);
      await vidsDelay(220);
    }
    await ensureVidsPromptBoxExpanded();

    // [v1.2.45] 画幅硬门禁二次复核：严禁切画幅失败后仍按旧方向盲提交浪费额度
    const afterSummary = readSettingsSummary();
    if (!aspectRe.test(afterSummary)) {
      throw new Error(`画幅门禁拦截：Google Vids 未能切换至 ${isLandscape ? "16:9 横屏" : "9:16 竖屏"}（当前设置: ${afterSummary.slice(0, 80)}），已中止提交`);
    }
  }

  function getVidsPreviewEl() {
    const sel = "img.inputPreviewItemPreview, .inputPreviewItemPreviewContainer img";
    const candidates = Array.from(document.querySelectorAll(sel));
    for (const img of candidates) {
      if (img.offsetParent === null) continue;
      // 排除历史生成卡片里的 prompt 缩略图（generationPromptViewThumbnail），它不是输入框里的待上传参考图
      if (img.closest("[class*='generationPromptView'], [class*='GenerationPromptView'], [class*='generationHistory'], [class*='GenerationHistory']")) {
        continue;
      }
      const r = img.getBoundingClientRect();
      if (r.width >= 20 && r.height >= 20) return img;
    }
    return null;
  }

  function getVidsPreviewSrc() {
    const img = getVidsPreviewEl();
    if (!img) return "";
    const s = (img.getAttribute("src") || img.src || "").trim();
    return s.length > 10 ? s : "";
  }

  function hasVidsPreview() {
    return getVidsPreviewSrc().length > 10;
  }

  function triggerVidsHover(el) {
    if (!el) return;
    try {
      for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter"]) {
        el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true }));
      }
    } catch (_) {}
  }

  function findVidsRemoveBtn(img) {
    const rmSel = 'button.removeInputButtonButton, .removeInputButtonContainer button, button[aria-label="移除图片"], button[aria-label="移除圖片"], button[aria-label*="移除"], button[aria-label*="刪除"], button[aria-label*="删除"], button[aria-label*="이미지 삭제"], button[aria-label*="이미지 제거"], button[aria-label*="삭제"], button[aria-label*="제거"], button[aria-label*="Remove" i], button[aria-label*="Delete" i], button[aria-label*="Close" i], button[aria-label*="Eliminar" i], button[aria-label*="Usuń" i]';
    const box = img
      ? (img.closest(".inputPreviewItemPreviewContainer, [class*='inputPreview'], [class*='InputPreview'], [class*='previewItem']") || img.parentElement)
      : null;
    if (box) {
      const btnInBox = box.querySelector(rmSel);
      if (btnInBox && !btnInBox.disabled) return btnInBox;
      const anyBtns = Array.from(box.querySelectorAll("button")).filter((b) => !b.disabled);
      if (anyBtns.length === 1) return anyBtns[0];
    }
    const g = document.querySelector(rmSel);
    return g && !g.disabled ? g : null;
  }

  async function clearVidsPreview() {
    for (let rmTry = 0; rmTry < 6 && hasVidsPreview(); rmTry++) {
      const img = getVidsPreviewEl();
      if (img) {
        triggerVidsHover(img);
        triggerVidsHover(img.parentElement);
        if (img.parentElement && img.parentElement.parentElement) {
          triggerVidsHover(img.parentElement.parentElement);
        }
        await vidsDelay(120);
      }
      const rmBtn = findVidsRemoveBtn(img);
      if (rmBtn) {
        vidsClick(rmBtn);
        for (let w = 0; w < 8 && hasVidsPreview(); w++) await vidsDelay(200);
        if (!hasVidsPreview()) return true;
      }
      if (rmTry === 2 && hasVidsPreview()) {
        const clearRe = /(清除|清空|지우기|초기화|Clear)/i;
        const clearBtn = document.querySelector("button.promptTextAreaMenuBarClearLabel") ||
          Array.from(document.querySelectorAll(".promptTextAreaMenuBarRightActions button, .promptTextAreaMenuBarV2Container button"))
            .find((b) => clearRe.test((b.textContent || "").trim()) || clearRe.test(b.getAttribute("data-tooltip") || "") || clearRe.test(b.getAttribute("aria-label") || ""));
        if (clearBtn && !clearBtn.disabled && clearBtn.getAttribute("aria-disabled") !== "true") {
          vidsClick(clearBtn);
          for (let w = 0; w < 8 && hasVidsPreview(); w++) await vidsDelay(220);
          if (!hasVidsPreview()) return true;
        }
      }
      await vidsDelay(180);
    }
    return !hasVidsPreview();
  }

  async function uploadVidsImage(job) {
    if (!job.ref_image_b64) return true;
    await ensureVidsPromptBoxExpanded();
    // [v1.2.46+] 严防串图门禁：贴新图前强制清空残留旧预览图并记录旧 src，绝不把上一镜残留预览误判为新图已上传！
    if (hasVidsPreview()) {
      await clearVidsPreview();
    }
    const prevSrc = getVidsPreviewSrc();
    if (prevSrc) {
      const imgNow = getVidsPreviewEl();
      const boxCls = imgNow && imgNow.parentElement ? (imgNow.parentElement.className || "").toString().slice(0, 60) : "";
      throw new Error(`Google Vids 旧参考图预览未能清除(${boxCls || "no-box"})，已中止上传防串图`);
    }
    const bin = atob(job.ref_image_b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const file = new File([arr], job.ref_image_name || "ref.png", { type: job.ref_image_mime || "image/png" });
    const dt = new DataTransfer();
    dt.items.add(file);
    let editor = null;
    for (let w = 0; w < 12 && !editor; w++) {
      editor = document.querySelector("div.promptTextAreaPromptRichTextInputInternal[contenteditable='true']") ||
        document.querySelector(".promptTextAreaPromptRichTextInput") ||
        document.querySelector("[jsname='ZeIRi'][role='textbox']");
      if (!editor) {
        if (w === 3 || w === 7) await ensureVidsPromptBoxExpanded();
        await vidsDelay(350);
      }
    }
    if (!editor) throw new Error("未找到 Google Vids 输入框");
    editor.focus();
    editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
    editor.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    for (let w = 0; w < 22; w++) {
      await vidsDelay(400);
      const curSrc = getVidsPreviewSrc();
      if (curSrc && curSrc !== prevSrc) return true;
    }
    throw new Error("Google Vids 参考图上传超时，未检测到新预览图");
  }

  async function submitVidsPrompt(finalPrompt) {
    await ensureVidsPromptBoxExpanded();
    const editor = document.querySelector("div.promptTextAreaPromptRichTextInputInternal[contenteditable='true']") ||
      document.querySelector("[jsname='ZeIRi'][role='textbox']");
    if (!editor) throw new Error("未找到 Google Vids 提示词输入框");
    editor.focus();
    vidsClick(editor);
    await vidsDelay(150);
    let injected = false;
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      injected = document.execCommand("insertText", false, finalPrompt);
    } catch (_e) {}
    if (!injected || (editor.textContent || "").trim() !== finalPrompt.trim()) {
      editor.textContent = finalPrompt;
    }
    editor.classList.remove("promptTextAreaPromptRichTextInputInternalIsEmpty");
    editor.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: finalPrompt }));
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: finalPrompt }));
    editor.dispatchEvent(new Event("change", { bubbles: true }));
    await vidsDelay(350);

    const findGenBtn = () => {
      const byCls = document.querySelector(
        "button.collapsiblePromptBoxGenerateButton, button[data-idom-class*='collapsiblePromptBoxGenerateButton'], .promptTextAreaMenuBarRightActions button:not(.promptTextAreaMenuBarClearLabel)"
      );
      if (byCls) return byCls;
      const cands = Array.from(document.querySelectorAll("button[aria-label='生成'], button[aria-label='產生'], button[aria-label='发送'], button[aria-label='생성'], button[aria-label='만들기'], button[aria-label='보내기'], button[aria-label='Generate' i]"));
      return cands.find((b) => b.getAttribute("role") !== "tab" && !b.classList.contains("collapsiblePromptBoxTabButton")) || null;
    };
    let genBtn = null;
    for (let i = 0; i < 15; i++) {
      const b = findGenBtn();
      if (b && !b.disabled && !b.hasAttribute("disabled") && b.getAttribute("aria-disabled") !== "true") {
        genBtn = b;
        break;
      }
      await vidsDelay(300);
    }
    if (!genBtn) {
      genBtn = findGenBtn();
      if (!genBtn) throw new Error("未找到 Google Vids [生成] 按钮");
      genBtn.removeAttribute("disabled");
      genBtn.disabled = false;
      genBtn.setAttribute("aria-disabled", "false");
    }
    const touchTarget = genBtn.querySelector(".javascriptMaterialdesignGm3WizIconButtonFilled-icon-button__touch") || genBtn;
    vidsClick(touchTarget);
    await vidsDelay(450);
    const stillExp = document.querySelector(".collapsiblePromptBoxContainerWithTabsExpanded");
    const stillBtn = findGenBtn();
    if (stillBtn && stillExp && !stillBtn.disabled && !stillBtn.hasAttribute("disabled") && stillBtn.getAttribute("aria-disabled") !== "true") {
      stillBtn.click();
      await vidsDelay(350);
    }
  }

  async function harvestVidsVideoUrl(jobId, videoUrl) {
    if (vidsHarvestingJobs.has(jobId)) return;
    vidsHarvestingJobs.add(jobId);
    try {
      let b64 = "";
      try {
        const MAX_VIDS_VIDEO_BYTES = 100 * 1024 * 1024;
        if (isAllowedGoogleMediaUrl(videoUrl)) {
          const resp = await fetch(videoUrl, { credentials: "include" });
          if (resp.ok) {
            const ct = (resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
            const contentLen = Number(resp.headers.get("content-length") || 0);
            const isVideoCt = !ct || ct.startsWith("video/") || ct === "application/octet-stream";
            if (isVideoCt && !(contentLen > 0 && contentLen > MAX_VIDS_VIDEO_BYTES)) {
              const blob = await resp.blob();
              if (blob.size <= MAX_VIDS_VIDEO_BYTES) {
                b64 = await new Promise((resolve) => {
                  const rd = new FileReader();
                  rd.onloadend = () => {
                    const s = String(rd.result || "");
                    const idx = s.indexOf(",");
                    resolve(idx >= 0 ? s.slice(idx + 1) : "");
                  };
                  rd.onerror = () => resolve("");
                  rd.readAsDataURL(blob);
                });
              }
            }
          }
        }
      } catch (_e) {}
      report(jobId, "completed", "", { video_url: videoUrl, video_b64: b64 });
    } finally {
      vidsHarvestingJobs.delete(jobId);
    }
  }

  function scanVidsDomForVideos() {
    if (!vidsPendingJobs.length) return;
    const cur = vidsPendingJobs[0];
    const failedEls = Array.from(document.querySelectorAll(".appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer"));
    const newFailed = failedEls.find((el) => !cur.existingFailedEls.has(el));
    if (newFailed) {
      const msg = (newFailed.querySelector(".appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailErrorMessage")?.textContent || newFailed.textContent || "Vids 生成失败").trim();
      if (/条款|條款|정책|위반|policy|violat/i.test(msg)) vidsPolicyFailedIds.add(cur.jobId);
      vidsPendingJobs.shift();
      report(cur.jobId, "failed", `Vids 生成失败: ${msg}`);
      return;
    }
    let foundUrl = "";
    const thumbs = Array.from(document.querySelectorAll(
      ".appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer[data-generation-id], " +
      ".appsDocsAiGenerativeaiVideoUiSidebarWizVideogenerationthumbnailsContainer [data-generation-id]"
    ));
    for (const c of thumbs) {
      const gId = c.getAttribute("data-generation-id") || "";
      const v = c.querySelector("video");
      const rawSrc = v ? (v.getAttribute("src") || v.currentSrc || v.src || "") : "";
      const cleanSrc = rawSrc.trim().replace(/&amp;/g, "&");
      if (cleanSrc && cleanSrc.startsWith("https://") && !vidsHarvestedUrls.has(cleanSrc)) {
        if ((gId && !cur.existingGenIds.has(gId)) || !cur.existingVideoUrls.has(cleanSrc)) {
          foundUrl = cleanSrc;
          break;
        }
      }
    }
    if (!foundUrl) {
      const vids = Array.from(document.querySelectorAll(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogenerationthumbnailsContainer video, video.appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnail"));
      for (const v of vids) {
        const cleanSrc = (v.getAttribute("src") || v.currentSrc || v.src || "").trim().replace(/&amp;/g, "&");
        if (cleanSrc && cleanSrc.startsWith("https://") && !cur.existingVideoUrls.has(cleanSrc) && !vidsHarvestedUrls.has(cleanSrc)) {
          foundUrl = cleanSrc;
          break;
        }
      }
    }
    if (foundUrl) {
      vidsHarvestedUrls.add(foundUrl);
      vidsPendingJobs.shift();
      harvestVidsVideoUrl(cur.jobId, foundUrl);
    }
  }

  function harvestVidsByPromptMatch(items) {
    if (!Array.isArray(items) || !items.length) return;
    const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const thumbs = Array.from(document.querySelectorAll(
      ".appsDocsAiGenerativeaiVideoUiSidebarWizSuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer[data-generation-id], " +
      ".appsDocsAiGenerativeaiVideoUiSidebarWizVideogenerationthumbnailsContainer [data-generation-id]"
    ));
    if (!thumbs.length) return;
    for (const item of items) {
      if (!item || !item.job_id || !item.prompt || vidsHarvestingJobs.has(item.job_id)) continue;
      const sn = extractUniqueSnippet(item.prompt);
      const token = norm(sn);
      if (token.length < 10) continue;
      const shortTok = token.slice(-24);
      for (const c of thumbs) {
        const v = c.querySelector("video");
        const cleanSrc = (v ? (v.getAttribute("src") || v.currentSrc || v.src || "") : "").trim().replace(/&amp;/g, "&");
        if (!cleanSrc || !cleanSrc.startsWith("https://") || vidsHarvestedUrls.has(cleanSrc)) continue;
        const txt = norm((c.innerText || "") + " " + Array.from(c.querySelectorAll("[aria-label],[title]")).map((el) => (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "")).join(" "));
        if (txt.includes(token) || txt.includes(shortTok)) {
          vidsHarvestedUrls.add(cleanSrc);
          harvestVidsVideoUrl(item.job_id, cleanSrc);
          break;
        }
      }
    }
  }

  async function execVidsJob(job) {
    try {
      const useCreate = job.vids_tab === "create" || vidsPolicyFailedIds.has(job.job_id);
      const rawArVids = String(job.aspect_ratio || "").trim();
      const isLandscape = rawArVids
        ? /16:9|landscape|horizontal|横版|橫版/i.test(rawArVids)
        : /16:9|landscape|横版|橫版/i.test(String(job.prompt || ""));
      await ensureVidsSidebarAndAnimateTab(useCreate);
      await expandAndClearVidsPromptBox();
      await syncVidsSettings(job.seconds || 8, isLandscape);
      await uploadVidsImage(job);
      // [v1.2.45] 上传参考图后二次复核画幅/时长，防止贴图自动重置 Vids 画幅
      await syncVidsSettings(job.seconds || 8, isLandscape);
      const existingGenIds = new Set(Array.from(document.querySelectorAll("[data-generation-id]")).map((e) => e.getAttribute("data-generation-id")).filter(Boolean));
      const existingVideoUrls = new Set(Array.from(document.querySelectorAll(".appsDocsAiGenerativeaiVideoUiSidebarWizVideogenerationthumbnailsContainer video, video")).map((v) => (v.getAttribute("src") || v.currentSrc || v.src || "").trim().replace(/&amp;/g, "&")).filter(Boolean));
      const existingFailedEls = new Set(Array.from(document.querySelectorAll(".appsDocsAiGenerativeaiVideoUiSidebarWizFailedvideogenerationthumbnailContainer")));
      vidsPendingJobs.push({ jobId: job.job_id, existingGenIds, existingVideoUrls, existingFailedEls, submittedAt: Date.now() });
      await submitVidsPrompt(String(job.prompt || "").trim());
      report(job.job_id, "submitted");
    } catch (err) {
      const idx = vidsPendingJobs.findIndex((x) => x.jobId === job.job_id);
      if (idx >= 0) vidsPendingJobs.splice(idx, 1);
      report(job.job_id, "failed", String(err.message || err));
    }
  }

  window.addEventListener("message", async (ev) => {
    if (ev.source !== window || ev.origin !== location.origin || !ev.data || ev.data.type !== "THIN_EXEC_JOB") return;
    const job = ev.data.job;
    if (!job || !job.job_id) return;
    if (IS_VIDS) {
      await execVidsJob(job);
      return;
    }

    const pendingTiles = document.querySelectorAll("flow-pending-tile").length;
    if (pendingTiles >= 3) {
      report(job.job_id, "failed", "并发槽位已满 (>=3)，稍后重试");
      return;
    }

    const pInst = window.__thinPageInst || window.pageInstance;
    const pBox = window.__thinPromptBox || window.promptBoxInstance;
    if (!pInst) {
      report(job.job_id, "failed", "未检测到 Flow pageInstance，请先进入项目页并刷新");
      return;
    }

    try {
      let gi = null;
      for (const k in pInst) {
        const v = pInst[k];
        if (v && typeof v === "object" && "firstFrame" in v && "aspectRatio" in v) {
          gi = v;
          break;
        }
      }
      if (!gi) throw new Error("找不到 gi 配置对象");

      const findSig = (pred) => {
        for (const k in gi) {
          const fn = gi[k];
          if (typeof fn === "function" && typeof fn.set === "function") {
            try { if (pred(fn())) return fn; } catch (e) {}
          }
        }
        return null;
      };

      // 0. 极速前置零余额门禁（v1.2.71）：
      // 切秒数之前，Flow 页面可能仍停留在上一单的 10s(30分) 默认配置，导致 26 分账号在按钮/gi.j3 上显示“点数不足”。
      // 因此切秒数前仅拦截“彻底 0 积分/额度归零”的明确信号，绝不误杀还有 14~29 分、能跑 4s/6s/7s/8s 的有分账号！
      const checkCreditsExhaustedEarly = () => {
        const nodes = document.querySelectorAll('[role="alert"], [role="dialog"], snack-bar-container, simple-snack-bar, mat-snack-bar-container');
        for (const n of nodes) {
          const txt = (n.innerText || n.getAttribute("aria-label") || "").trim();
          if (!txt) continue;
          if (/out of credits|run out of|\bno credits\b|\b0\s*credits\b|0\s*积分|0\s*積分|0\s*点数|0\s*點數|没有剩余|沒有剩餘|已用完|已耗尽/i.test(txt)) {
            return txt.slice(0, 80);
          }
        }
        return "";
      };
      const earlyCreditErr = checkCreditsExhaustedEarly();
      if (earlyCreditErr) {
        throw new Error(`积分不足/没有余额，自动跳过当前浏览器: ${earlyCreditErr}`);
      }

      // 1. 彻底清空上一条残余提示词与旧挂图（防贴错/串词/残留老图）
      const clearBtn = document.querySelector('button[aria-label="清除提示"], button[aria-label="Clear prompt"]');
      if (clearBtn && typeof clearBtn.click === "function") {
        clearBtn.click();
        await new Promise((r) => setTimeout(r, 350));
      }
      gi.clear();
      await new Promise((r) => setTimeout(r, 300));
      // 若输入框内仍残留旧图芯片，逐个点掉芯片上的移除按钮
      const preBox = document.querySelector("flow-prompt-box");
      if (preBox) {
        for (let rTry = 0; rTry < 5; rTry++) {
          const oldImgs = preBox.querySelectorAll("img");
          if (!oldImgs.length) break;
          oldImgs.forEach((im) => {
            const chip = im.closest('[class*="chip"], [class*="attachment"], [class*="media"], [class*="preview"], [class*="thumb"], div');
            const rmBtn = chip ? chip.querySelector('button, [role="button"]') : null;
            if (rmBtn && typeof rmBtn.click === "function") rmBtn.click();
          });
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      const editorEl = document.querySelector('flow-prompt-box [contenteditable], [role="textbox"][contenteditable="true"]');
      if (editorEl) {
        editorEl.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
        editorEl.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 150));
      }

      const targetMode = (job.mode === "VIDEO_REFERENCES") ? "VIDEO_REFERENCES" : "VIDEO_FRAMES";
      const rawAr = String(job.aspect_ratio || "").trim();
      const isLandscape = rawAr
        ? /16:9|landscape|horizontal|横版|橫版/i.test(rawAr)
        : /16:9|landscape|横版|橫版/i.test(String(job.prompt || ""));
      findSig((v) => v === "VIDEO_REFERENCES" || v === "VIDEO_FRAMES" || v === "IMAGE")?.set(targetMode);
      await new Promise((r) => setTimeout(r, 250));
      gi.setAspectRatio(isLandscape ? "LANDSCAPE" : "PORTRAIT");
      // [v1.2.30 铁锁] 统一安全的底部输入栏按钮查询器：彻底禁止任何兜底扫到左侧工具栏 / 导航栏 / 顶栏！
      const getSafeComposerBtns = (selector = 'button, [role="button"], [role="combobox"], [role="tab"]') => {
        const vhSafe = window.innerHeight || 900;
        const root = document.querySelector("flow-prompt-box")
          || (editorEl ? editorEl.closest("flow-prompt-box, form, [class*='prompt-box'], [class*='promptBox'], [class*='composer']") : null)
          || document;
        const isDocRoot = root === document;
        return Array.from(root.querySelectorAll(selector)).filter((b) => {
          if (b.closest("aside, nav, header, [role='navigation'], [class*='sidebar'], [class*='rail'], [class*='left-nav'], [class*='drawer'], [class*='tool']")) return false;
          const r = b.getBoundingClientRect ? b.getBoundingClientRect() : null;
          if (r && (r.width === 0 || r.height === 0)) return false;
          // [v1.2.50] 长提示词撑高输入框会把左上角[开始]/[⇄]顶到 top<72%：容器本身在 prompt-box 内绝不误杀
          const inPromptBox = !isDocRoot || Boolean(b.closest("flow-prompt-box"));
          if (!inPromptBox && r && r.left < 110 && r.top < vhSafe * 0.72) return false;
          if (isDocRoot && r && r.top < vhSafe * 0.58) return false;
          return true;
        });
      };
      // [v1.2.39] 通用多语言 DOM 兜底：同步支持 VIDEO_FRAMES(视频+帧) 与 VIDEO_REFERENCES(视频+素材) 双模式切换
      if (targetMode === "VIDEO_FRAMES" || targetMode === "VIDEO_REFERENCES") {
        try {
          const allBoxBtns = getSafeComposerBtns('button, [role="button"], [role="combobox"], [role="tab"]');
          const hasFrameSlotNow = allBoxBtns.some((b) => {
            const t = `${b.getAttribute("aria-label") || ""} ${(b.innerText || "").trim()}`.trim();
            return /^(开始|開始|首帧|起始|start|first\s*frame|시작|inicio|início|inizio|début|początek|anfang|начало)$/i.test(t)
              || /start\s*frame|first\s*frame|首帧|开始帧|첫\s*번째\s*프레임|pierwsz.*klatk|primo\s*fotogram|primer\s*fotogram/i.test(t)
              || /swap_horiz|compare_arrows|sync_alt/i.test(b.innerHTML || "");
          });
          const curModeSigVal = (() => {
            try { return typeof gi?.mode === "function" ? String(gi.mode() || "") : String(gi?.mode || ""); } catch (_e) { return ""; }
          })();
          const isVideoTab = (s) => /^\s*(视频|視頻|video|vídeo|vidéo|비디오|wideo|видео|ビデオ)\s*$/i.test(s);
          const isFramesTab = (s) => /^\s*(帧|幀|frames?|프레임|klatki|fotogrammi|fotogramas|cuadros|images|bilder|кадры|フレーム)\s*$/i.test(s);
          const isIngredientsTab = (s) => /^\s*(素材|材料|元素|ingredients?|references?|애셋|składniki|elementi|elementos|ingrédients|zutaten|материалы)\s*$/i.test(s);
          const clickMatchingOpt = async (matcher) => {
            const opts = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="tab"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"], [role="tablist"] [role="tab"], [role="dialog"] button, [role="dialog"] [role="tab"]'));
            const hit = opts.find((o) => {
              const r = o.getBoundingClientRect ? o.getBoundingClientRect() : null;
              if (r && (r.width === 0 || r.height === 0)) return false;
              const s = (o.innerText || o.getAttribute("aria-label") || "").trim();
              return matcher(s);
            });
            if (hit) {
              hit.click();
              await new Promise((r) => setTimeout(r, 250));
              return true;
            }
            return false;
          };
          const needSwitch = targetMode === "VIDEO_FRAMES"
            ? !hasFrameSlotNow
            : (hasFrameSlotNow || (curModeSigVal && curModeSigVal !== "VIDEO_REFERENCES"));
          if (needSwitch) {
            const wantSubTab = targetMode === "VIDEO_FRAMES" ? isFramesTab : isIngredientsTab;
            let directTab = allBoxBtns.find((b) => wantSubTab((b.innerText || "").trim()));
            if (directTab) {
              directTab.click();
              await new Promise((r) => setTimeout(r, 250));
            } else {
              const pillBtn = allBoxBtns.find((b) => {
                const s = `${(b.innerText || "").trim()} ${b.getAttribute("aria-label") || ""}`;
                return /(ingredients|references|素材|材料|帧|幀|frames?|애셋|składniki|elementi|elementos|图像|圖像|image|imagen|obraz|이미지|视频|視頻|video|vídeo|vidéo|비디오|wideo|nano\s*banana|imagen\s*\d|veo|omni)/i.test(s)
                  && !/(清除|clear|生成|generate|create|开始|start)/i.test(s);
              });
              if (pillBtn) {
                pillBtn.click();
                await new Promise((r) => setTimeout(r, 350));
                await clickMatchingOpt(isVideoTab);
                await clickMatchingOpt(wantSubTab);
                if (document.querySelector(".cdk-overlay-pane")) {
                  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                  await new Promise((r) => setTimeout(r, 200));
                }
              }
            }
          }
        } catch (_e) {}
      }
      // 强制把每次生成数量锁定为 1（防止默认 x2 每次生成 2 个浪费额度与触发串片）
      try {
        const ctorSrc = gi.constructor ? gi.constructor.toString() : "";
        const mCnt = ctorSrc.match(/this\.(\w+)=[^;]+:1\);/);
        if (mCnt && gi[mCnt[1]] && typeof gi[mCnt[1]].set === "function") {
          gi[mCnt[1]].set(1);
        } else {
          const cntSig = findSig((v) => typeof v === "number" && (v === 1 || v === 2 || v === 3 || v === 4));
          if (cntSig && cntSig() !== 1) cntSig.set(1);
        }
        const targetSec = Number(job.seconds) || 8;
        const mDur = ctorSrc.match(/this\.(\w+)=[^;]+8\);/);
        const durKey = mDur ? mDur[1] : "";
        if (durKey && gi[durKey] && typeof gi[durKey].set === "function") {
          gi[durKey].set(targetSec);
        }
        // 强锁所有输出数量信号为 1（防止默认 x2/x4 一次生成 4 个烧光积分）
        for (const k of Object.keys(gi)) {
          if (k === durKey) continue;
          const fn = gi[k];
          if (typeof fn === "function" && typeof fn.set === "function") {
            try {
              const v = fn();
              if (v === 2 || v === 3 || v === 4) {
                fn.set(1);
              }
            } catch (_e) {}
          }
        }
        // 分辨率锁定：若内部信号为 360/360p，切换为 720/720p
        const resSigStr = findSig((v) => typeof v === "string" && /360p?/i.test(v));
        if (resSigStr) resSigStr.set(resSigStr().includes("p") ? "720p" : "720");
        const resSigNum = findSig((v) => typeof v === "number" && v === 360);
        if (resSigNum) resSigNum.set(720);
      } catch (e) {}
      // DOM UI 兜底：若页面生成数量按钮显示 x2 / x3 / x4，点击强制切换为 x1（绝不允许一次生成 4 个烧积分）
      try {
        const cntBtn = getSafeComposerBtns('button, [role="button"], [role="combobox"]')
          .find((b) => /\bx\s*[234]\b/i.test((b.innerText || "").trim() + " " + (b.getAttribute("aria-label") || "")));
        if (cntBtn) {
          cntBtn.click();
          await new Promise((r) => setTimeout(r, 250));
          const cntOpts = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'));
          const opt1 = cntOpts.find((o) => /^\s*(x\s*1|1)\s*$/i.test((o.innerText || "").trim()) || /\bx\s*1\b/i.test((o.innerText || "").trim()));
          if (opt1) {
            opt1.click();
            await new Promise((r) => setTimeout(r, 250));
          } else {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        }
      } catch (_e) {}
      // DOM UI 兜底：若页面分辨率按钮显示 360p/360，点击切换到 720p
      try {
        const resBtn = getSafeComposerBtns('button, [role="button"], [role="combobox"]')
          .find((b) => /\b360\s*p?\b/i.test((b.innerText || "").trim() + " " + (b.getAttribute("aria-label") || "")));
        if (resBtn) {
          resBtn.click();
          await new Promise((r) => setTimeout(r, 250));
          const resOpts = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'));
          const opt720 = resOpts.find((o) => /\b720\s*p?\b/i.test((o.innerText || "").trim()));
          if (opt720) {
            opt720.click();
            await new Promise((r) => setTimeout(r, 200));
          } else {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        }
      } catch (_e) {}
      // DOM UI 兜底：若页面秒数按钮仍与 targetSec 不一致，点击切到 6s / 8s / 10s
      try {
        const targetSec = Number(job.seconds) || 8;
        const durBtn = getSafeComposerBtns('button, [role="button"], [role="combobox"]')
          .find((b) => /^\s*(4|5|6|8|10|12)\s*s\s*$/i.test((b.innerText || "").trim()) || /duration|时长|秒/i.test(b.getAttribute("aria-label") || ""));
        if (durBtn) {
          const curTxt = (durBtn.innerText || "").trim();
          if (!new RegExp(`^\\s*${targetSec}\\s*s\\s*$`, "i").test(curTxt)) {
            durBtn.click();
            await new Promise((r) => setTimeout(r, 250));
            const durOpts = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'));
            const optSec = durOpts.find((o) => new RegExp(`^\\s*${targetSec}\\s*s?\\s*$`, "i").test((o.innerText || "").trim()));
            if (optSec) {
              optSec.click();
              await new Promise((r) => setTimeout(r, 200));
            } else {
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            }
          }
        }
      } catch (e) {}
      // DOM UI 兜底：若页面仍显示 x2/x3/x4，点击切回 x1
      try {
        const cntBtn = getSafeComposerBtns('button, [role="button"], [role="combobox"]')
          .find((b) => /^\s*x?\s*[234]\s*$/i.test((b.innerText || "").trim()) || /outputs|数量|每批/i.test(b.getAttribute("aria-label") || ""));
        if (cntBtn && /\b[234]\b/.test((cntBtn.innerText || "") + " " + (cntBtn.getAttribute("aria-label") || ""))) {
          cntBtn.click();
          await new Promise((r) => setTimeout(r, 250));
          const cntOpts = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'));
          const opt1 = cntOpts.find((o) => /^\s*x?\s*1\s*$/i.test((o.innerText || "").trim()));
          if (opt1) {
            opt1.click();
            await new Promise((r) => setTimeout(r, 200));
          } else {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        }
      } catch (e) {}
      const rawModel = String(job.model || "").trim();
      const wantOmni = /omni|abra/i.test(rawModel);
      const targetModel = wantOmni
        ? "abra"
        : (rawModel.startsWith("veo_")
            ? rawModel
            : (/fast/i.test(rawModel) ? "veo_3_1_fast" : "veo_3_1_lite_low_priority"));
      const VIDEO_MODELS = new Set(["abra", "veo_3_1_lite", "veo_3_1_fast", "veo_3_1_quality", "veo_3_1_lite_low_priority"]);
      // 1) 精确匹配视频模型 Signal（包含 "abra" 即 Omni 的内部枚举值，绝不漏掉！）
      let modelSig = findSig((v) => typeof v === "string" && VIDEO_MODELS.has(v));
      if (!modelSig) {
        for (const keyPat of [/^videoModel$/i, /video.*model/i, /^model$/i]) {
          for (const k in gi) {
            const fn = gi[k];
            if (keyPat.test(k) && typeof fn === "function" && typeof fn.set === "function") {
              try { if (typeof fn() === "string" && !/imagen|image/i.test(fn())) { modelSig = fn; break; } } catch (e) {}
            }
          }
          if (modelSig) break;
        }
      }
      if (!modelSig) {
        modelSig = findSig((v) => typeof v === "string" && !/imagen|image/i.test(v) && /(veo|omni|abra)/i.test(v));
      }
      if (modelSig) {
        modelSig.set(targetModel);
        await new Promise((r) => setTimeout(r, 200));
      }
      // 2) DOM UI 兜底：若页面模型按钮与目标不符，直接点击下拉菜单切换（仅限底部输入栏，严禁误点左侧工具栏）
      let modelBtn = getSafeComposerBtns('button, [role="button"], [role="combobox"]')
        .find((b) => /\b(omni|veo|lite|lower priority|low priority)\b/i.test(b.innerText || b.getAttribute("aria-label") || ""));
      const wantFast = /fast/i.test(targetModel);
      if (modelBtn) {
        const curBtnTxt = (modelBtn.innerText || modelBtn.getAttribute("aria-label") || "").trim();
        const isWrongModel = wantOmni
          ? !/omni/i.test(curBtnTxt)
          : (/omni/i.test(curBtnTxt) || (!wantFast && !/(lite|low)/i.test(curBtnTxt)));
        if (isWrongModel) {
          modelBtn.click();
          await new Promise((r) => setTimeout(r, 350));
          const opts = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'));
          let targetOpt = null;
          if (wantOmni) {
            targetOpt = opts.find((o) => /omni/i.test(o.innerText || "") && /1\.1/i.test(o.innerText || ""))
              || opts.find((o) => /omni/i.test(o.innerText || ""));
          } else {
            targetOpt = wantFast
              ? opts.find((o) => /fast/i.test(o.innerText || "") && !/lite|low|omni/i.test(o.innerText || ""))
              : (opts.find((o) => /(low|lower\s*priority)/i.test(o.innerText || "") && !/omni/i.test(o.innerText || "")) ||
                 opts.find((o) => /lite/i.test(o.innerText || "") && !/omni/i.test(o.innerText || "")));
          }
          if (targetOpt) {
            targetOpt.click();
            await new Promise((r) => setTimeout(r, 300));
          } else {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        }
      }
      // 3) 模型硬门禁：确保目标模型与页面当前模型一致
      if (wantOmni) {
        const checkTxt = modelBtn ? (modelBtn.innerText || modelBtn.getAttribute("aria-label") || "").trim() : "";
        if ((modelSig && modelSig() !== "abra") && !/omni/i.test(checkTxt)) {
          throw new Error(`模型门禁拦截：目标为 Omni 1.1，但当前为 (${checkTxt || (modelSig && modelSig())})，已中止提交`);
        }
      } else if (targetModel.startsWith("veo_")) {
        if (modelSig && modelSig() === "abra") {
          modelSig.set(targetModel);
          await new Promise((r) => setTimeout(r, 200));
        }
        const checkTxt = modelBtn ? (modelBtn.innerText || modelBtn.getAttribute("aria-label") || "").trim() : "";
        if ((modelSig && modelSig() === "abra") || /omni/i.test(checkTxt)) {
          throw new Error(`模型门禁拦截：当前仍为 Omni (${checkTxt || (modelSig && modelSig())})，已中止提交防误扣积分`);
        }
      }

      // 2. 先写入并校验提示词（避免后续挂图被 selectAll 误删）
      const targetPrompt = String(job.prompt || "");
      const snippet = extractUniqueSnippet(targetPrompt);
      const promptSig = findSig((v) => v && typeof v === "object" && !Array.isArray(v) && Object.values(v).some(Array.isArray));
      if (promptSig) {
        const pKey = Object.keys(promptSig())[0];
        if (pKey) {
          promptSig.set({ [pKey]: [{ type: "text", content: targetPrompt }] });
          await new Promise((r) => setTimeout(r, 300));
        }
      }

      const curEditorTxt = normMatchText(editorEl ? editorEl.innerText : "");
      if (editorEl && snippet && !curEditorTxt.includes(snippet)) {
        editorEl.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, targetPrompt);
        editorEl.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 350));
      }

      // 后台未聚焦标签页兜底：若 execCommand 被静默忽略，使用 ClipboardEvent('paste') 与 InputEvent('beforeinput') 写入
      if (editorEl && snippet && !normMatchText(editorEl.innerText).includes(snippet)) {
        try {
          const dtPaste = new DataTransfer();
          dtPaste.setData("text/plain", targetPrompt);
          editorEl.focus();
          const sel = window.getSelection();
          if (sel) {
            const rng = document.createRange();
            rng.selectNodeContents(editorEl);
            sel.removeAllRanges();
            sel.addRange(rng);
          }
          editorEl.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dtPaste, bubbles: true, cancelable: true }));
          await new Promise((r) => setTimeout(r, 300));
        } catch (_e) {}
      }
      if (editorEl && snippet && !normMatchText(editorEl.innerText).includes(snippet)) {
        try {
          editorEl.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: targetPrompt, bubbles: true, cancelable: true }));
          editorEl.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: targetPrompt, bubbles: true }));
          await new Promise((r) => setTimeout(r, 300));
        } catch (_e) {}
      }

      // 门禁：提交前校验 Signal 或编辑器文本确实包含本条提示词核心片段，绝不贴错提交（兼容后台标签页 DOM 延迟重绘）
      const sigTxt = normMatchText(
        promptSig && promptSig()
          ? Object.values(promptSig()).flat().map((x) => (x && x.content) || "").join(" ")
          : ""
      );
      const verifiedTxt = normMatchText(editorEl ? editorEl.innerText : "");
      const plainCheck = normMatchText(snippet.replace(/<[^>]+>/g, " "));
      const checkToken = plainCheck.length >= 16 ? plainCheck.slice(-24).trim() : "";
      if (checkToken && !sigTxt.includes(checkToken) && !verifiedTxt.includes(checkToken)) {
        throw new Error("提示词写入校验失败（编辑器内容与当前任务不匹配），已拦截防串词");
      }

      // Match existing reference image in collection by filename (strict exact-first, never substring-match short names like 1.jpg)
      if (job.ref_image_name) {
        const stripExt = (s) => String(s || "").trim().toLowerCase().replace(/\.(jpg|jpeg|png|webp)$/i, "");
        const normFull = (s) => stripExt(s).replace(/[^\p{L}\p{N}]/gu, "");
        const normNoIdx = (s) => stripExt(s).replace(/^\d+[-_]/, "").replace(/[^\p{L}\p{N}]/gu, "");

        const isSafeSignalOrGetter = (key, fn) => {
          if (typeof fn !== "function" || fn.length !== 0) return false;
          if (/delete|remove|dialog|modal|confirm|clear|reset|submit|create|close|open|edit|save|download|upload|navigate/i.test(key)) return false;
          if (typeof fn.set === "function" || typeof fn.asReadonly === "function") return true;
          if (Object.getOwnPropertySymbols(fn).length > 0) return true;
          try {
            const code = fn.toString();
            if (/delete|remove|dialog|modal|confirm|open\(|close\(/i.test(code)) return false;
            return code.length < 220 && code.includes("return");
          } catch (e) {
            return false;
          }
        };
        const isImageMedia = (m) => {
          if (!m || !m.id) return false;
          const kind = String(m.type || m.mediaType || m.kind || m.mimeType || "").toUpperCase();
          if (kind.includes("VIDEO") || kind.includes("AUDIO")) return false;
          if (m.videoUrl || m.videoUri || m.durationSeconds || m.duration) return false;
          const raw = String(m.displayName || m.name || m.title || m.fileName || "").trim().toLowerCase();
          if (/\.(mp4|mov|webm|mkv|avi)$/i.test(raw)) return false;
          return true;
        };
        const getAllImageItems = () => {
          const out = [];
          const seen = new Set();
          for (const k of Object.keys(pInst)) {
            let arr = null;
            const val = pInst[k];
            if (Array.isArray(val)) arr = val;
            else if (isSafeSignalOrGetter(k, val)) {
              try { arr = val(); } catch (e) {}
            }
            if (!Array.isArray(arr)) continue;
            for (const m of arr) {
              if (isImageMedia(m) && !seen.has(m.id)) {
                seen.add(m.id);
                out.push(m);
              }
            }
          }
          return out;
        };

        const _uploadCacheStorageKey = "__thin_uploaded_map::" + location.pathname;
        window.__thinUploadedByName = window.__thinUploadedByName || (() => {
          try { return JSON.parse(sessionStorage.getItem(_uploadCacheStorageKey) || "{}"); } catch (_e) { return {}; }
        })();
        const saveUploadCache = () => {
          try { sessionStorage.setItem(_uploadCacheStorageKey, JSON.stringify(window.__thinUploadedByName)); } catch (_e) {}
        };
        const ensureCollectionImage = async (imgName, imgHash, imgB64, imgMime, forceUpload = false) => {
          const targetBase = stripExt(imgName);
          const targetFull = normFull(imgName);
          const targetNoIdx = normNoIdx(imgName);
          const matchMediaArr = (arr) => {
            if (!Array.isArray(arr)) return null;
            let hit = arr.find((m) => {
              if (!isImageMedia(m)) return false;
              const raw = m.displayName || m.name || m.title || m.fileName || "";
              return stripExt(raw) === targetBase || normFull(raw) === targetFull;
            });
            if (hit) return hit;
            if (targetNoIdx.length >= 4) {
              hit = arr.find((m) => {
                if (!isImageMedia(m)) return false;
                const raw = m.displayName || m.name || m.title || m.fileName || "";
                return normNoIdx(raw) === targetNoIdx;
              });
              if (hit) return hit;
            }
            if (targetNoIdx.length >= 8) {
              hit = arr.find((m) => {
                if (!isImageMedia(m)) return false;
                const nm = normNoIdx(m.displayName || m.name || m.title || m.fileName || "");
                return nm.length >= 8 && (nm.includes(targetNoIdx) || targetNoIdx.includes(nm));
              });
              if (hit) return hit;
            }
            return null;
          };
          const getImgFailCode = (m) => {
            if (!m || typeof m !== "object") return "";
            const od = String(m.yc?.od || (Array.isArray(m.history) && m.history[0]?.od) || m.status || "").toLowerCase();
            const qf = String(m.yc?.Qf || (Array.isArray(m.history) && m.history[0]?.Qf) || m.error || "");
            if (od === "failed" || /PUBLIC_ERROR_|PROMINENT_PEOPLE|POLICY_VIOLATION/i.test(qf)) {
              return qf || "UPLOAD_FAILED";
            }
            return "";
          };
          const isImgReady = (m) => {
            if (!m || !m.id || String(m.id).startsWith("temp")) return false;
            if (getImgFailCode(m)) return false;
            // [v1.2.69] 若存在新版 yc 元数据对象，必须等 yc.Is===true 或拿到 yc.Cc 图片 URL 才算真正上传成功，杜绝半途把 pending/即将 failed 的死图塞进输入框！
            if (m.yc && typeof m.yc === "object") {
              if (!m.yc.Cc && m.yc.Is !== true) return false;
            }
            return true;
          };
          const safeImgName = (imgMime === "image/jpeg" && /\.(png|webp)$/i.test(imgName || ""))
            ? String(imgName).replace(/\.(png|webp)$/i, ".jpg")
            : imgName;
          const uploadFileName = imgHash ? `vf_${imgHash}_${safeImgName}` : safeImgName;
          const uploadCacheKey = `${imgHash || "nohash"}:${imgName}`;
          const findInCollection = () => {
            // [v1.2.58 修复] 优先从 getAllImageItems() 列表头部(最新上传、排在选图浮层最顶部的副本)按精确哈希匹配，
            // 避免旧缓存 __thinUploadedByName 锁死在早先被顶到列表底部的老 UUID 上导致浮层前 7 张永远撞不上！
            if (imgHash) {
              const hashPrefix = `vf_${imgHash}_`.toLowerCase();
              const hashHit = getAllImageItems().find((m) => {
                if (!isImgReady(m)) return false;
                const raw = String(m.displayName || m.name || m.title || m.fileName || "").toLowerCase();
                return raw.startsWith(hashPrefix);
              });
              if (hashHit) {
                window.__thinUploadedByName[uploadCacheKey] = hashHit.id;
                return hashHit;
              }
            }
            const cachedId = window.__thinUploadedByName[uploadCacheKey];
            if (cachedId) {
              const cachedHit = getAllImageItems().find((m) => m.id === cachedId && isImgReady(m));
              if (cachedHit) return cachedHit;
            }
            if (window.__thinCollKey && window.__thinCollKey in pInst) {
              try {
                const v = pInst[window.__thinCollKey];
                const arr = typeof v === "function" ? v() : v;
                const hit = matchMediaArr(arr);
                if (hit && isImgReady(hit)) return hit;
              } catch (e) {}
            }
            for (const k of Object.keys(pInst)) {
              const val = pInst[k];
              if (Array.isArray(val)) {
                const hit = matchMediaArr(val);
                if (hit && isImgReady(hit)) { window.__thinCollKey = k; return hit; }
                continue;
              }
              if (isSafeSignalOrGetter(k, val)) {
                try {
                  const arr = val();
                  const hit = matchMediaArr(arr);
                  if (hit && isImgReady(hit)) { window.__thinCollKey = k; return hit; }
                } catch (e) {}
              }
            }
            return null;
          };

          let foundImg = forceUpload ? null : findInCollection();
          if (!foundImg && imgB64) {
            const beforeIds = new Set(getAllImageItems().map((m) => m.id));
            const bin = atob(imgB64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            const file = new File([arr], uploadFileName, { type: imgMime || "image/jpeg" });

            // 优先使用 Flow 内部直传方法 __thinFlowUploadFn（不弹菜单、绝不误点"创建集合"）
            let uploadedDirect = false;
            try {
              if (!window.__thinFlowUploadFn && pInst) {
                for (const o of Object.keys(pInst)) {
                  const fn = pInst[o];
                  if (typeof fn === "function" && fn.length === 0) {
                    try {
                      const code = fn.toString();
                      if (code.includes("mutate") || code.includes("clipboard") || code.includes("writeText") || code.includes("share")) continue;
                      const s = fn();
                      if (s && s.source && s.accept) {
                        const protoKeys = Reflect.ownKeys(Object.getPrototypeOf(s));
                        for (const pk of protoKeys) {
                          if (pk === "constructor") continue;
                          const ufn = s[pk];
                          if (typeof ufn === "function" && ufn.toString().includes("Failed to upload media")) {
                            window.__thinFlowUploadFn = (files) => pInst[o]()[pk](files);
                            break;
                          }
                        }
                        if (window.__thinFlowUploadFn) break;
                      }
                    } catch (_e) {}
                  }
                }
              }
              if (window.__thinFlowUploadFn) {
                await window.__thinFlowUploadFn([file]);
                uploadedDirect = true;
              }
            } catch (_e) {}

            const dt = new DataTransfer();
            dt.items.add(file);

            // 若直传方法不可用，优先直接塞入现有 <input type="file">（零点击、绝不误点左侧工具栏！），再兜底点上传按钮
            if (!uploadedDirect) {
            pendingAutoUploadDt = dt;
            let triggeredByMenu = false;
            const setInputFilesSafely = (el) => {
              try {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "files")?.set;
                if (setter) setter.call(el, dt.files);
                else el.files = dt.files;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
              } catch (e) {}
            };
            try {
              const directInps = Array.from(document.querySelectorAll('input[type="file"][accept*="image"], input[type="file"]'));
              if (directInps.length) {
                setInputFilesSafely(directInps[0]);
                pendingAutoUploadDt = null;
                triggeredByMenu = true;
              }
              const pickBottomLeftAddTrigger = () => {
                const vh = window.innerHeight || 900;
                const vw = window.innerWidth || 1440;
                const candidates = Array.from(document.querySelectorAll(
                  'button.add-menu-trigger, button[aria-label*="上传"], button[aria-label*="Upload"], button[aria-label*="添加媒体"], button[aria-label*="Add media"]'
                )).filter((b) => {
                  if (!b || b.disabled) return false;
                  // [v1.2.30 铁锁] 严禁点击左侧工具栏 / 导航栏 / 侧边栏任何按钮！
                  if (b.closest("aside, nav, header, [role='navigation'], [class*='sidebar'], [class*='rail'], [class*='left-nav'], [class*='drawer'], [class*='tool']")) return false;
                  const txt = (b.innerText || "").trim();
                  const aria = (b.getAttribute("aria-label") || "").trim();
                  if (/集合|collection|folder|文件夹|工具|tool|scene|场景|storyboard|菜单|menu|设置|settings|历史|history|library|库/i.test(txt + " " + aria)) return false;
                  const rect = b.getBoundingClientRect();
                  if (rect.width < 12 || rect.height < 12) return false;
                  // 排除屏幕最左侧 100px 竖条工具区（无论上下）以及上半屏右侧区域
                  if (rect.left < 100 && !b.closest("flow-prompt-box")) return false;
                  if (rect.top < vh * 0.45 && rect.left > vw * 0.5) return false;
                  return true;
                });
                if (!candidates.length) return null;
                const inPrompt = candidates.filter((b) => b.closest("flow-prompt-box"));
                const pool = inPrompt.length ? inPrompt : candidates.filter((b) => b.getBoundingClientRect().top >= vh * 0.55);
                if (!pool.length) return null;
                pool.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
                return pool[0];
              };
              const addTrigger = pendingAutoUploadDt ? pickBottomLeftAddTrigger() : null;
              if (addTrigger && typeof addTrigger.click === "function") {
                if (document.querySelector('.cdk-overlay-pane')) {
                  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                  await new Promise((r) => setTimeout(r, 200));
                }
                addTrigger.click();
                await new Promise((r) => setTimeout(r, 500));
                const overlayBtns = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], [role="menu"] button, [role="menu"] [role="menuitem"], [role="dialog"] button, [class*="picker"] button, [class*="popover"] button'));
                const upBtn = overlayBtns.find((b) => {
                  const lbl = (b.innerText || "") + " " + (b.getAttribute("aria-label") || "");
                  return !/集合|collection|folder|文件夹/i.test(lbl) && /上传|上傳|upload|업로드|アップロード|subir|device|computer|本地|file|image|图片/i.test(lbl);
                });
                if (upBtn) {
                  upBtn.click();
                  triggeredByMenu = true;
                  // 给劫持器足够时间消费 pendingAutoUploadDt，绝不二次塞入导致上传 2 张图
                  for (let uWait = 0; uWait < 12 && pendingAutoUploadDt; uWait++) {
                    await new Promise((r) => setTimeout(r, 150));
                  }
                } else {
                  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                }
              }
              if ((!triggeredByMenu || pendingAutoUploadDt) && pendingAutoUploadDt) {
                const inps = Array.from(document.querySelectorAll('input[type="file"][accept*="image"], input[type="file"]'));
                // 严格只对第一个 file input 塞一次，严禁遍历多个 input 导致一次上传 2 张重复图！
                if (inps.length) {
                  setInputFilesSafely(inps[0]);
                  pendingAutoUploadDt = null;
                }
              }
              if (pendingAutoUploadDt) {
                const dropTarget = document.querySelector("flow-prompt-box") || document.querySelector("main") || document.body;
                if (dropTarget) {
                  for (const evtName of ["dragenter", "dragover", "drop"]) {
                    try { dropTarget.dispatchEvent(new DragEvent(evtName, { bubbles: true, cancelable: true, dataTransfer: dt })); } catch (e) {}
                  }
                }
              }
            } finally {
              pendingAutoUploadDt = null;
            }
            }
            const uploadStartMs = Date.now();
            // [v1.2.71] 强制使用真实墙钟 25s 上限，防止后台标签页 setTimeout 节流将 60 轮拖成 3~5 分钟触发 180s 无回执止损
            for (let t = 0; t < 60 && !foundImg && (Date.now() - uploadStartMs < 25000); t++) {
              await new Promise((r) => setTimeout(r, 500));
              if (!forceUpload) {
                foundImg = findInCollection();
                if (foundImg && foundImg.id) {
                  window.__thinUploadedByName[uploadCacheKey] = foundImg.id;
                  window.__thinJustUploadedIds = window.__thinJustUploadedIds || new Map();
                  window.__thinJustUploadedIds.set(String(foundImg.id), { ts: Date.now(), beforeCount: beforeIds.size });
                  saveUploadCache();
                  await new Promise((r) => setTimeout(r, 1200));
                  foundImg = getAllImageItems().find((m) => m.id === foundImg.id) || findInCollection() || foundImg;
                  if (foundImg && foundImg.id) {
                    window.__thinJustUploadedIds.set(String(foundImg.id), { ts: Date.now(), beforeCount: beforeIds.size });
                  }
                }
              }
              if (!foundImg) {
                const allNow = getAllImageItems();
                // [v1.2.68] 立刻检测刚刚上传的图是否被 Google Flow 直接风控拒绝(如 PUBLIC_ERROR_PROMINENT_PEOPLE_UPLOAD)，绝不把死图塞进输入框！
                const failedNew = allNow.slice(0, 8).find((m) => !beforeIds.has(m.id) && getImgFailCode(m));
                if (failedNew) {
                  throw new Error(`参考图上传被 Google Flow 拦截 (${getImgFailCode(failedNew)}): ${imgName}`);
                }
                // 仅检查最新出现在列表头部(前 5 项)或强制重传时新增的真新图，绝不误捡滚动懒加载刷出的历史旧图！
                const headNow = forceUpload ? allNow.filter((m) => !beforeIds.has(m.id)) : allNow.slice(0, 5);
                const newImg = headNow.find((m) => {
                  if (beforeIds.has(m.id)) return false;
                  const rawNm = String(m.displayName || m.name || m.title || m.fileName || "").toLowerCase();
                  if (rawNm && imgHash && !rawNm.includes(imgHash.toLowerCase()) && !rawNm.includes(targetBase)) {
                    return false;
                  }
                  const tsRaw = m.creationTime || m.createdAt || m.createTime || m.updatedAt || m.timestamp;
                  if (tsRaw) {
                    const tsMs = typeof tsRaw === "number" ? (tsRaw < 1e12 ? tsRaw * 1000 : tsRaw) : Date.parse(String(tsRaw));
                    if (Number.isFinite(tsMs) && (uploadStartMs - tsMs) > 180000) return false;
                  }
                const hasMediaReady = isImgReady(m);
                if (!hasMediaReady) return false;
                  return true;
                });
                if (newImg) {
                  foundImg = newImg;
                  window.__thinUploadedByName[uploadCacheKey] = newImg.id;
                  window.__thinJustUploadedIds = window.__thinJustUploadedIds || new Map();
                  window.__thinJustUploadedIds.set(String(newImg.id), { ts: Date.now(), beforeCount: beforeIds.size });
                  saveUploadCache();
                  await new Promise((r) => setTimeout(r, 1200));
                  foundImg = getAllImageItems().find((m) => m.id === newImg.id) || newImg;
                  if (foundImg && foundImg.id) {
                    window.__thinJustUploadedIds.set(String(foundImg.id), { ts: Date.now(), beforeCount: beforeIds.size });
                  }
                }
              }
            }
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
          if (!foundImg) throw new Error(`当前集合未找到参考图: ${imgName} [coll=${getAllImageItems().length}]`);
          return foundImg;
      };

      let foundImg = await ensureCollectionImage(job.ref_image_name, job.ref_image_hash, job.ref_image_b64, job.ref_image_mime);
      let endImg = job.end_image_name
        ? await ensureCollectionImage(job.end_image_name, job.end_image_hash, job.end_image_b64, job.end_image_mime)
        : null;

        let animateImageFn = null;
        let addRefFn = null;
        let bindFn = null;
        let bindFnSrc = "";
        let proto = Object.getPrototypeOf(pInst);
        while (proto && proto !== Object.prototype) {
          for (const k of Reflect.ownKeys(proto)) {
            const fn = pInst[k];
            if (typeof fn === "function" && fn.length >= 1) {
              try {
                const code = fn.toString();
                if (
                  !animateImageFn &&
                  code.includes("VIDEO_FRAMES") &&
                  code.includes("FIRST_FRAME") &&
                  code.includes("ANIMATE_IMAGE") &&
                  !code.includes("PROMPT_BOX") &&
                  !code.includes("submit")
                ) {
                  animateImageFn = fn.bind(pInst);
                }
                if (
                  !addRefFn &&
                  code.includes("VIDEO_REFERENCES") &&
                  code.includes("VIDEO_TILE_REFERENCE") &&
                  !code.includes("PROMPT_BOX") &&
                  !code.includes("submit")
                ) {
                  addRefFn = fn.bind(pInst);
                }
                if (
                  !bindFn &&
                  code.includes("VIDEO_FRAMES") &&
                  code.includes("VIDEO_REFERENCES") &&
                  !code.includes("PROMPT_BOX") &&
                  !code.includes("submit")
                ) {
                  bindFn = fn.bind(pInst);
                  bindFnSrc = code.replace(/\s+/g, " ").slice(0, 140);
                }
              } catch (e) {}
            }
          }
          proto = Object.getPrototypeOf(proto);
        }
        if (animateImageFn || addRefFn) {
          bindFnSrc = `${animateImageFn ? "ANIMATE_IMAGE" : ""}${animateImageFn && addRefFn ? "+" : ""}${addRefFn ? "VIDEO_TILE_REF" : ""}`;
        }
        if (!bindFn) {
          bindFn = addRefFn || (() => {});
          if (!bindFnSrc) bindFnSrc = "DOM_ONLY";
        }
        const collectUuidsSafe = (obj) => {
          const out = new Set();
          if (!obj || typeof obj !== "object") return out;
          try {
            const s = JSON.stringify(obj);
            if (s) {
              const ms = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
              if (ms) ms.forEach((u) => out.add(u.toLowerCase()));
            }
          } catch (_e) {
            try {
              for (const v of Object.values(obj)) {
                if (typeof v === "string" && /^[0-9a-f-]{32,40}$/i.test(v)) out.add(v.toLowerCase());
              }
            } catch (_e2) {}
          }
          return out;
        };
        const matchesImgObj = (cid, imgObj, expectedName = "", expectedHash = "") => {
          if (!cid) return false;
          if (!imgObj) return true;
          const sCid = String(cid);
          const sCidLow = sCid.toLowerCase();
          if (sCid === String(imgObj.id || "") || (imgObj.primaryMediaId && sCid === String(imgObj.primaryMediaId))) return true;
          // [v1.2.60] 深度 UUID 集合比对：兼容新版 Flow 前端把媒体 UUID 藏在嵌套字段(oc/Fb/Bb/Bc/mediaGenerationId 等)！
          try {
            if (collectUuidsSafe(imgObj).has(sCidLow)) return true;
          } catch (_ue) {}
          // [v1.2.35/60] 兼容媒体库中存在同一张参考图的多个上传副本(不同 UUID)：按实际媒体对象的文件名/哈希前缀核验确系同一张图！
          try {
            const allItems = getAllImageItems();
            const matchedItem = allItems.find((m) => m && (
              String(m.id || "") === sCid ||
              String(m.primaryMediaId || "") === sCid ||
              collectUuidsSafe(m).has(sCidLow)
            ));
            if (matchedItem) {
              const mRaw = String(matchedItem.displayName || matchedItem.name || matchedItem.title || matchedItem.fileName || "");
              const tRaw = String(imgObj.displayName || imgObj.name || imgObj.title || imgObj.fileName || expectedName || "");
              if (expectedHash && mRaw.toLowerCase().includes(`vf_${String(expectedHash).toLowerCase()}_`)) return true;
              if (mRaw && tRaw && stripExt(mRaw) === stripExt(tRaw)) return true;
              if (expectedName && mRaw && stripExt(mRaw).includes(stripExt(expectedName))) return true;
            }
          } catch (_me) {}
          return false;
        };
        const getGiMaList = () => {
          try {
            if (gi && typeof gi.ma === "function") {
              const arr = gi.ma();
              if (Array.isArray(arr)) return arr;
            }
            if (gi && typeof gi.na === "function") {
              const arr = gi.na();
              if (Array.isArray(arr)) return arr;
            }
            if (gi) {
              for (const k of Object.keys(gi)) {
                const fn = gi[k];
                if (typeof fn === "function" && typeof fn.set === "function") {
                  try {
                    const arr = fn();
                    if (Array.isArray(arr) && arr.length > 0 && arr[0] && (arr[0].id || arr[0].mediaId) && (arr[0].position || arr[0].fe || arr[0].te)) {
                      return arr;
                    }
                  } catch (_s) {}
                }
              }
            }
          } catch (_e) {}
          return [];
        };
        // [v1.2.62 终极破壁] 动态探测新版 Flow 前端 gi 原型上的原生首尾帧挂载方法 qw({id:a,position:b})，0.3秒零点击直挂！
        let giPosSetterFn = null;
        let giPosSetterName = "";
        try {
          let gp = gi ? Object.getPrototypeOf(gi) : null;
          while (gp && gp !== Object.prototype && !giPosSetterFn) {
            for (const pk of Reflect.ownKeys(gp)) {
              if (pk === "constructor") continue;
              const fn = gi[pk];
              if (typeof fn !== "function") continue;
              const cs = fn.toString();
              if (/\(\s*\{\s*id\s*:\s*\w+\s*,\s*position\s*:\s*\w+/i.test(cs) && cs.includes(".update(")) {
                giPosSetterFn = fn.bind(gi);
                giPosSetterName = String(pk);
                break;
              }
            }
            gp = Object.getPrototypeOf(gp);
          }
        } catch (_gps) {}
        if (giPosSetterFn && bindFnSrc === "DOM_ONLY") {
          bindFnSrc = `GI_POS(${giPosSetterName})`;
        }
        const findGiNaSig = () => {
          if (!gi) return null;
          if (typeof gi.na === "function" && typeof gi.na.set === "function") return gi.na;
          if (typeof gi.ma === "function" && typeof gi.ma.set === "function") return gi.ma;
          for (const k of Object.keys(gi)) {
            const fn = gi[k];
            if (typeof fn === "function" && typeof fn.set === "function") {
              try {
                const arr = fn();
                if (Array.isArray(arr) && arr.length > 0 && arr[0] && (arr[0].id || arr[0].mediaId)) return fn;
              } catch (_s) {}
            }
          }
          return null;
        };
        const countComposerImgsEarly = () => {
          const isComp = (el) => {
            if (!el || el === document.body || el === document.documentElement) return false;
            if (el.tagName === "MAIN" || el.tagName === "SECTION") return false;
            if (el.querySelector("video, flow-media-tile, flow-image-tile, flow-video-tile, flow-pending-tile")) return false;
            const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (r && r.height > 0 && r.height > Math.max(480, window.innerHeight * 0.78)) return false;
            return true;
          };
          let box = document.querySelector("flow-prompt-box");
          if (!box && editorEl) {
            const byC = editorEl.closest("flow-prompt-box, form, [class*='prompt-box'], [class*='promptBox'], [class*='composer']");
            if (byC && isComp(byC)) box = byC;
            let cur = editorEl.parentElement;
            for (let i = 0; i < 4 && cur && cur !== document.body; i++) {
              if (!isComp(cur)) break;
              if (cur.querySelector("img")) { box = cur; break; }
              if (cur.querySelector("button.generate-icon-button, button[aria-label*='生成'], button[aria-label*='Generate'], button[aria-label*='Create']")) box = cur;
              cur = cur.parentElement;
            }
          }
          if (!box) return 0;
          return Array.from(box.querySelectorAll("img")).filter((im) => {
            const s = String(im.getAttribute("src") || "").trim();
            if (!s || /\.svg(\?|$)|gstatic\.com|\/icons\//i.test(s)) return false;
            const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
            return !r || (r.width >= 16 && r.height >= 16);
          }).length;
        };
        let lastPosDiag = "";
        const attachViaGiPosSetter = async (imgObj, isLast = false, learnedPos = undefined) => {
          if (!giPosSetterFn || !imgObj) return false;
          const pos = learnedPos !== undefined ? learnedPos : (isLast ? "LAST_FRAME" : "FIRST_FRAME");
          const candIds = [];
          if (imgObj.primaryMediaId) candIds.push(String(imgObj.primaryMediaId));
          if (imgObj.id && !candIds.includes(String(imgObj.id))) candIds.push(String(imgObj.id));
          if (!candIds.length) return false;
          const minNeeded = isLast ? 2 : 1;
          const naSig = findGiNaSig();
          const diagParts = [];
          for (let ci = 0; ci < candIds.length; ci++) {
            const cid = candIds[ci];
            try {
              findSig((v) => v === "VIDEO_REFERENCES" || v === "VIDEO_FRAMES" || v === "IMAGE")?.set("VIDEO_FRAMES");
            } catch (_m) {}
            try {
              giPosSetterFn({ id: cid, position: pos });
            } catch (_pe) {}
            await new Promise((r) => setTimeout(r, 900));
            const curId = isLast ? getGiLastId() : getGiFirstId();
            const imgs1 = countComposerImgsEarly();
            diagParts.push(`c${ci}(${cid.slice(0,6)}):qw[id=${curId.slice(0,6)},im=${imgs1}]`);
            if (curId && imgs1 >= minNeeded) {
              await restoreAfterNativeAnimate();
              lastPosDiag = diagParts.join(";");
              return true;
            }
            if (naSig) {
              try {
                const prevArr = Array.isArray(naSig()) ? naSig().filter((x) => x && x.te !== pos && x.position !== pos && x.fe !== pos) : [];
                const mediaUrl = String(imgObj.yc?.Cc || (Array.isArray(imgObj.history) && imgObj.history[0]?.Cc) || imgObj.Cc || "");
                const mediaAr = Number(imgObj.yc?.aspectRatio || imgObj.aspectRatio) || (isLandscape ? (16 / 9) : (9 / 16));
                const entry = {
                  id: cid,
                  mediaId: cid,
                  mediaType: "IMAGE",
                  aspectRatio: mediaAr,
                  kc: {},
                  te: pos,
                  ...(mediaUrl ? { Cc: mediaUrl } : {}),
                  Ag: { top: 0, left: 0, bottom: 1, right: 1 },
                };
                naSig.set(isLast ? [...prevArr, entry] : [entry, ...prevArr]);
                await new Promise((r) => setTimeout(r, 500));
                const curIdA = isLast ? getGiLastId() : getGiFirstId();
                const imgsA = countComposerImgsEarly();
                diagParts.push(`naSet[id=${curIdA.slice(0,6)},im=${imgsA},u=${mediaUrl?1:0}]`);
                if (curIdA && imgsA >= minNeeded) {
                  await restoreAfterNativeAnimate();
                  lastPosDiag = diagParts.join(";");
                  return true;
                }
              } catch (_ne) { diagParts.push(`naErr=${String(_ne).slice(0,25)}`); }
            }
            // [v1.2.68] 若当前 ID 未真正渲染出可见缩略图(如裂图/死图)，必须清空并恢复提示词，严禁残留破损占位符！
            if (!isLast) {
              try { gi.clear(); } catch (_gc) {}
              await new Promise((r) => setTimeout(r, 150));
              await restoreAfterNativeAnimate();
            }
          }
          lastPosDiag = diagParts.join(";");
          return false;
        };
        const getGiFirstId = () => {
          try {
            const f = typeof gi?.firstFrame === "function" ? gi.firstFrame() : gi?.firstFrame;
            if (f && (f.id || f.mediaId)) return String(f.id || f.mediaId);
            const ma = getGiMaList();
            if (ma.length) {
              const firstItem = ma.find((x) => x && (x.fe === "FIRST_FRAME" || x.te === "FIRST_FRAME" || x.position === "FIRST_FRAME")) || ma[0];
              if (firstItem && (firstItem.id || firstItem.mediaId)) return String(firstItem.id || firstItem.mediaId);
            }
            return "";
          } catch (_e) { return ""; }
        };
        const getGiLastId = () => {
          try {
            const l = typeof gi?.lastFrame === "function" ? gi.lastFrame() : gi?.lastFrame;
            if (l && (l.id || l.mediaId)) return String(l.id || l.mediaId);
            const ma = getGiMaList();
            if (ma.length >= 2) {
              const lastItem = ma.find((x) => x && (x.fe === "LAST_FRAME" || x.te === "LAST_FRAME" || x.position === "LAST_FRAME")) || ma[1];
              if (lastItem && (lastItem.id || lastItem.mediaId)) return String(lastItem.id || lastItem.mediaId);
            }
            return "";
          } catch (_e) { return ""; }
        };
        // [v1.2.31] 当原生 animateImageFn(cR) 调用 this.Oa.clear() 后，立即通过 Signal 毫秒级无闪烁恢复提示词/画幅/秒数/模型/数量=1
        const restoreAfterNativeAnimate = async () => {
          try {
            gi.setAspectRatio(isLandscape ? "LANDSCAPE" : "PORTRAIT");
            const cntSig2 = findSig((v) => typeof v === "number" && (v === 1 || v === 2 || v === 3 || v === 4));
            if (cntSig2 && cntSig2() !== 1) cntSig2.set(1);
            const tSec = Number(job.seconds) || 8;
            const dSigN = findSig((v) => typeof v === "number" && [3, 4, 5, 6, 7, 8, 9, 10, 12].includes(v));
            if (dSigN) dSigN.set(tSec);
            const dSigS = findSig((v) => typeof v === "string" && /^\d+s?$/i.test(v) && [3, 4, 5, 6, 7, 8, 9, 10, 12].includes(parseInt(v, 10)));
            if (dSigS) dSigS.set(dSigS().endsWith("s") ? `${tSec}s` : String(tSec));
            if (modelSig) modelSig.set(targetModel);
            if (promptSig) {
              const pKey2 = Object.keys(promptSig() || {})[0];
              if (pKey2) promptSig.set({ [pKey2]: [{ type: "text", content: targetPrompt }] });
            }
            await new Promise((r) => setTimeout(r, 250));
          } catch (_re) {}
        };
        let lastSetFrameErr = "";
        const forceSetGiFrames = () => {
          try {
            if (gi && typeof gi.mode === "function" && gi.mode() !== targetMode && typeof gi.mode.set === "function") {
              gi.mode.set(targetMode);
            }
            if (targetMode === "VIDEO_FRAMES" && gi) {
              // [v1.2.53 修复] 动态探测 gi / pBox 原型上设置 FIRST_FRAME 的原生方法（适配新版 Flow 前端构建）
              const invokeGiFrameSetter = (imgObj, isLast) => {
                if (!imgObj) return false;
                if (!isLast && typeof gi.setFirstFrame === "function") { gi.setFirstFrame(imgObj); return true; }
                if (isLast && typeof gi.setLastFrame === "function") { gi.setLastFrame(imgObj); return true; }
                if (!isLast && gi.firstFrame && typeof gi.firstFrame.set === "function") { gi.firstFrame.set(imgObj); return true; }
                if (isLast && gi.lastFrame && typeof gi.lastFrame.set === "function") { gi.lastFrame.set(imgObj); return true; }
                const slotTag = isLast ? "LAST_FRAME" : "FIRST_FRAME";
                try {
                  let gp = Object.getPrototypeOf(gi);
                  while (gp && gp !== Object.prototype) {
                    for (const pk of Reflect.ownKeys(gp)) {
                      if (pk === "constructor") continue;
                      const gfn = gi[pk];
                      if (typeof gfn !== "function" || gfn.length < 1) continue;
                      const src = gfn.toString();
                      if (src.includes(slotTag) && !/clear|remove|delete|submit/i.test(src)) {
                        try {
                          if (gfn.length === 1) gfn.call(gi, imgObj);
                          else gfn.call(gi, imgObj, slotTag);
                          return true;
                        } catch (_ie) {}
                      }
                    }
                    gp = Object.getPrototypeOf(gp);
                  }
                } catch (_gpe) {}
                return false;
              };
              if (foundImg && getGiFirstId() !== String(foundImg.id || "")) {
                invokeGiFrameSetter(foundImg, false);
              }
              if (endImg && !matchesImgObj(getGiLastId(), endImg, job.end_image_name, job.end_image_hash)) {
                invokeGiFrameSetter(endImg, true);
              }
            }
          } catch (e) {
            lastSetFrameErr = String(e && e.message ? e.message : e).slice(0, 80);
          }
        };
        let lastDomAttachDiag = "";
        const tryDomAttachFrame = async (targetImg, targetName, isEndFrame = false) => {
          try {
            // [v1.2.30 铁锁] 严禁兜底扫整个 document（防止误点左侧工具栏按钮！），仅限底部输入栏容器
            const boxNow = document.querySelector("flow-prompt-box")
              || (editorEl ? editorEl.closest("flow-prompt-box, form, [class*='prompt-box'], [class*='promptBox'], [class*='composer']") : null)
              || (editorEl ? editorEl.parentElement?.parentElement : null);
            if (!boxNow) {
              lastDomAttachDiag = "noBoxNow";
              return false;
            }
            const vhNow = window.innerHeight || 900;
            const labelOf = (b) => `${b.getAttribute("aria-label") || ""} ${(b.innerText || "").trim()}`.trim();
            const isBoxPrompt = Boolean(boxNow.matches && boxNow.matches("flow-prompt-box"));
            const collectPromptBtns = () => Array.from(boxNow.querySelectorAll('button, [role="button"]')).filter((b) => {
              if (b.closest("aside, nav, header, [role='navigation'], [class*='sidebar'], [class*='rail'], [class*='left-nav'], [class*='tool']")) return false;
              const r = b.getBoundingClientRect ? b.getBoundingClientRect() : null;
              // [v1.2.50 修复] 长多行提示词或矮窗口会把输入框左上角[开始]/[⇄]顶至 top<72%：位于 flow-prompt-box 内或命中首尾帧/交换标签时严禁误杀
              const tBtn = labelOf(b);
              const isSlotOrInPrompt = isBoxPrompt
                || Boolean(b.closest("flow-prompt-box"))
                || /^(开始|開始|首帧|起始|start|first\s*frame|结束|結束|尾帧|end|last\s*frame)/i.test(tBtn)
                || /swap_horiz|compare_arrows|sync_alt/i.test(b.innerHTML || "");
              if (!isSlotOrInPrompt && r && r.left < 100 && r.top < vhNow * 0.72) return false;
              return !r || (r.width > 0 && r.height > 0);
            });
            let btns = collectPromptBtns();
            const isExcluded = (txt) => /生成|generate|清除|clear|veo|omni|lite|fast|quality|16:9|9:16|landscape|portrait|横|竖|x[1-4]|720|360|settings|设置|close|关闭|remove|移除|delete|删除|视频|video|图像|image|frames|帧|ingredients|素材/i.test(txt);
            const findSlotBtnFrom = (btnList) => {
              let found = btnList.find((b) => {
                const t = labelOf(b);
                return isEndFrame
                  ? /^(结束|結束|尾帧|end|last\s*frame|종료|終了|fin|final|fim|fine|koniec|ende|конец|kết\s*thúc|bitiş|akhir)$/i.test(t)
                    || /end\s*frame|last\s*frame|尾帧|结束帧|結束幀|마지막\s*프레임|종료|ostatni.*klatk|ultimo\s*fotogram|último\s*fotogram|dernier/i.test(t)
                  : /^(开始|開始|首帧|起始|start|first\s*frame|시작|inicio|início|inizio|début|początek|anfang|начало|bắt\s*đầu|başlangıç|awal|mulai)$/i.test(t)
                    || /start\s*frame|first\s*frame|首帧|开始帧|開始幀|起始帧|첫\s*번째\s*프레임|시작|pierwsz.*klatk|primo\s*fotogram|primer\s*fotogram|premier/i.test(t);
              });
              // 语言无关兜底：通过“交换首尾帧”按钮的左右相邻位置精准定位首帧(左侧)与尾帧(右侧)，任意语言界面 100% 通吃！
              if (!found) {
                const swapIdx = btnList.findIndex((b) => {
                  const t = labelOf(b);
                  const htmlTxt = (b.innerHTML || "");
                  return /swap_horiz|compare_arrows|sync_alt|交换.*帧|交換.*幀|바꾸|swap.*frame|intercambiar|zamień|scambia|échanger|tauschen|trocar|入れ替/i.test(t + " " + htmlTxt);
                });
                if (swapIdx > 0 && !isEndFrame && !/cancel|close|remove|图片素材/i.test(labelOf(btnList[swapIdx - 1]))) found = btnList[swapIdx - 1];
                else if (swapIdx >= 0 && swapIdx + 1 < btnList.length && isEndFrame && !/cancel|close|remove|图片素材/i.test(labelOf(btnList[swapIdx + 1]))) found = btnList[swapIdx + 1];
              }
              if (!found && !isEndFrame) {
                found = btnList.find((b) => {
                  const t = labelOf(b);
                  if (isExcluded(t)) return false;
                  return /^(add|\+|添加)$/i.test(t) || /add\s*(media|image|frame|start)|add_photo|添加.*(图|帧|素材)/i.test(t);
                });
              }
              return found || null;
            };
            let slotBtn = findSlotBtnFrom(btns);
            // [v1.2.51 修复] 首/尾帧槽位被上一镜残留芯片("图片素材 cancel")占用时，先点击 cancel 清空槽位再重找[开始]/[结束]按钮！
            if (!slotBtn) {
              const staleCancelBtns = btns.filter((b) => {
                const t = labelOf(b);
                const h = String(b.innerHTML || "");
                const hasChipImg = Boolean(b.querySelector("img")) || Boolean(b.parentElement && b.parentElement.querySelector("img"));
                return /图片素材.*cancel|media.*cancel|frame.*cancel|remove\s*(frame|image|media)|移除|删除图片/i.test(t)
                  || (hasChipImg && /\bcancel\b|\bclose\b/i.test(t + " " + h));
              });
              if (staleCancelBtns.length) {
                const targetCancel = isEndFrame && staleCancelBtns.length > 1 ? staleCancelBtns[staleCancelBtns.length - 1] : staleCancelBtns[0];
                const innerCancel = targetCancel.querySelector('button, [role="button"], mat-icon, [class*="cancel"], [class*="close"]');
                const clickEl = innerCancel || targetCancel;
                try {
                  const cr = clickEl.getBoundingClientRect ? clickEl.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
                  const cx = Math.round(cr.left + cr.width / 2);
                  const cy = Math.round(cr.top + cr.height / 2);
                  if (typeof PointerEvent !== "undefined") {
                    clickEl.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 1 }));
                    clickEl.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 0 }));
                  }
                  clickEl.click();
                } catch (_cc) {}
                await new Promise((r) => setTimeout(r, 500));
                btns = collectPromptBtns();
                slotBtn = findSlotBtnFrom(btns);
              }
            }
            if (!slotBtn) {
              lastDomAttachDiag = "noSlotBtn:" + btns.map((b) => labelOf(b).replace(/\s+/g, " ").slice(0, 18)).filter(Boolean).slice(0, 10).join("|");
              return false;
            }
            const beforeAllImgs = new Set(Array.from(document.querySelectorAll("img")));
            const fireRealClick = (el) => {
              try {
                const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
                const cx = Math.round(r.left + r.width / 2);
                const cy = Math.round(r.top + r.height / 2);
                if (typeof PointerEvent !== "undefined") {
                  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 1 }));
                  el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 0 }));
                }
                el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
                el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
                el.click();
              } catch (_ce) {
                try { el.click(); } catch (_ce2) {}
              }
            };
            if (document.querySelector(".cdk-overlay-pane")) {
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await new Promise((r) => setTimeout(r, 200));
            }
            fireRealClick(slotBtn);
            await new Promise((r) => setTimeout(r, 900));
            const rawOverlays = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], mat-dialog-container, [role="listbox"], [role="menu"], [popover]:popover-open'));
            // 过滤掉不可见(宽高为0)的隐藏浮层，并把最顶层 .cdk-overlay-pane / dialog 排在最前面（倒序优先）
            const overlays = rawOverlays
              .filter((el) => {
                const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                return !r || (r.width >= 40 && r.height >= 40);
              })
              .reverse()
              .sort((a, b) => {
                const score = (el) => (el.matches('.cdk-overlay-pane, [role="dialog"], mat-dialog-container, [popover]:popover-open') ? 0 : 1);
                return score(a) - score(b);
              });
            const newDomImgs = Array.from(document.querySelectorAll("img")).filter((im) => {
              if (beforeAllImgs.has(im)) return false;
              const src = String(im.getAttribute("src") || "").trim();
              if (!src || /\.svg(\?|$)|gstatic\.com|\/icons\//i.test(src)) return false;
              const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
              return !r || (r.width >= 24 && r.height >= 24);
            });
            const normTarget = stripExt(targetName || "");
            const pid = String(targetImg?.primaryMediaId || "");
            const mid = String(targetImg?.id || "");
            // 提取 targetImg 对象（含深层嵌套与 Angular signal getter）里的所有图片 URL 特征片段，直接与浮层 <img> src 精准 1:1 匹配
            const targetUrlTokens = [];
            const seenObjs = new Set();
            try {
              const pushToken = (v) => {
                if (typeof v !== "string") return;
                // [v1.2.52 修复] 严格仅采集真 URL / /asb/ / ANqv / AEOJ 图片资源 token，严禁宽泛匹配任意 24 位字符串导致误点错图！
                if (!(/^https?:\/\//i.test(v) || v.includes("/asb/") || /^(?:ANqv|AEOJ)[A-Za-z0-9_-]{12,}/.test(v) || /googleusercontent\.com/i.test(v)) || v.length <= 14) return;
                const cleanU = v.split("?")[0];
                if (cleanU.length > 14 && !targetUrlTokens.includes(cleanU)) targetUrlTokens.push(cleanU);
                const lastSeg = cleanU.split("/").filter(Boolean).pop() || "";
                if (lastSeg.length >= 14 && !targetUrlTokens.includes(lastSeg)) targetUrlTokens.push(lastSeg);
              };
              const safeGetterRe = /^(url|uri|src|fifeurl|thumbnailurl|previewurl|imageurl|media|image|primarymedia|asset|data|value|servingurl|asb|blob|path|link|href|preview|thumb|displayname|filename|name|title)$/i;
              const collectUrlTokens = (obj, depth) => {
                if (!obj || typeof obj !== "object" || depth > 4 || seenObjs.has(obj)) return;
                seenObjs.add(obj);
                for (const [k, v] of Object.entries(obj)) {
                  if (typeof v === "string") {
                    pushToken(v);
                  } else if (typeof v === "function" && v.length === 0 && (safeGetterRe.test(k) || /^[a-zA-Z_$]{1,3}$/.test(k))) {
                    try {
                      const codeS = v.toString();
                      if (!/mutate|delete|remove|submit|click|clear|reset|set\(/i.test(codeS)) {
                        const gv = v.call(obj);
                        if (typeof gv === "string") pushToken(gv);
                        else if (gv && typeof gv === "object") collectUrlTokens(gv, depth + 1);
                      }
                    } catch (_ge) {}
                  } else if (v && typeof v === "object") {
                    collectUrlTokens(v, depth + 1);
                  }
                }
                // 也检查对象原型上的只读 getter（Angular 压缩属性常挂在 prototype 上）
                try {
                  const pr = Object.getPrototypeOf(obj);
                  if (pr && pr !== Object.prototype && depth <= 2) {
                    for (const pk of Object.getOwnPropertyNames(pr)) {
                      if (pk === "constructor") continue;
                      const desc = Object.getOwnPropertyDescriptor(pr, pk);
                      if (desc && typeof desc.get === "function") {
                        try {
                          const gv = obj[pk];
                          if (typeof gv === "string") pushToken(gv);
                          else if (gv && typeof gv === "object") collectUrlTokens(gv, depth + 1);
                        } catch (_pe) {}
                      }
                    }
                  }
                } catch (_po) {}
              };
              collectUrlTokens(targetImg, 0);
            } catch (_tu) {}
            const justUploadedInfo = (window.__thinJustUploadedIds && mid) ? window.__thinJustUploadedIds.get(mid) : null;
            const justUploadedTs = typeof justUploadedInfo === "number" ? justUploadedInfo : (justUploadedInfo ? justUploadedInfo.ts : 0);
            const freshBeforeCount = (justUploadedInfo && typeof justUploadedInfo === "object" && typeof justUploadedInfo.beforeCount === "number") ? justUploadedInfo.beforeCount : -1;
            const isFreshUpload = justUploadedTs > 0 && (Date.now() - justUploadedTs) < 35000;
            let clicked = false;
            let ovImgTotal = newDomImgs.length;
            let sampleImgInfo = "";
            const targetHashNow = isEndFrame ? String(job.end_image_hash || "").toLowerCase() : String(job.ref_image_hash || "").toLowerCase();
            const matchNgContext = (im) => {
              const checkMediaObj = (obj) => {
                if (!obj || typeof obj !== "object") return false;
                const iid = String(obj.id || obj.mediaId || "");
                const ipid = String(obj.primaryMediaId || "");
                if (mid && iid === mid) return true;
                if (pid && (iid === pid || ipid === pid)) return true;
                const iraw = String(obj.displayName || obj.name || obj.fileName || obj.title || "");
                if (targetHashNow && iraw.toLowerCase().includes(`vf_${targetHashNow}_`)) return true;
                if (normTarget && iraw && stripExt(iraw) === normTarget) return true;
                return false;
              };
              try {
                let el = im;
                for (let step = 0; step < 8 && el; step++, el = el.parentElement) {
                  const ctx = el.__ngContext__;
                  if (!Array.isArray(ctx)) continue;
                  for (const item of ctx) {
                    if (!item) continue;
                    if (typeof item === "object") {
                      if (checkMediaObj(item)) return true;
                      for (const subK of ["media", "image", "asset", "item", "data", "value", "primaryMedia", "mediaItem"]) {
                        const sv = item[subK];
                        if (!sv) continue;
                        if (typeof sv === "object" && checkMediaObj(sv)) return true;
                        if (typeof sv === "function" && sv.length === 0) {
                          try { if (checkMediaObj(sv.call(item))) return true; } catch (_se0) {}
                        }
                      }
                    } else if (typeof item === "function" && item.length === 0) {
                      try { if (checkMediaObj(item())) return true; } catch (_se1) {}
                    }
                  }
                }
              } catch (_nce) {}
              return false;
            };
            window.__thinAsbSrcById = window.__thinAsbSrcById || {};
            const knownSrcForTarget = (mid && window.__thinAsbSrcById[mid]) || (pid && window.__thinAsbSrcById[pid]) || "";
            const matchPick = (imgs) => imgs.find((im) => {
              const alt = stripExt(im.getAttribute("alt") || im.getAttribute("title") || "");
              const src = String(im.getAttribute("src") || "");
              const srcNoQ = src.split("?")[0];
              const cardTxt = stripExt((im.closest('button, [role="option"], [role="menuitem"], [class*="tile"], [class*="card"], [class*="item"], div') || im).innerText || "");
              if (knownSrcForTarget && (src === knownSrcForTarget || (srcNoQ.length > 20 && srcNoQ === knownSrcForTarget.split("?")[0]))) return true;
              if (pid && src.includes(pid)) return true;
              if (mid && src.includes(mid)) return true;
              if (targetUrlTokens.some((tok) => src.includes(tok) || (srcNoQ.length > 25 && tok.includes(srcNoQ)))) return true;
              if (normTarget && (alt === normTarget || alt.includes(normTarget) || cardTxt.includes(normTarget))) return true;
              if (matchNgContext(im)) return true;
              return false;
            });
            let pick = null;
            for (const ov of overlays) {
              const getOvImgs = () => Array.from(ov.querySelectorAll("img")).filter((im) => {
                const src = String(im.getAttribute("src") || "").trim();
                if (!src || /\.svg(\?|$)|gstatic\.com|\/icons\//i.test(src)) return false;
                const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
                return !r || (r.width >= 24 && r.height >= 24);
              });
              let imgs = getOvImgs();
              ovImgTotal = Math.max(ovImgTotal, imgs.length);
              if (!imgs.length) continue;
              pick = matchPick(imgs);
              // [v1.2.65] 已有 giPosSetterFn 时跳过耗时滚动与 4 轮搜索，直接快速校验！
              if (!pick && !giPosSetterFn) {
                const scrollables = [ov, ...Array.from(ov.querySelectorAll('*'))].filter((el) => {
                  try { return el.scrollHeight > el.clientHeight + 20 && el.clientHeight > 60; } catch (_s) { return false; }
                });
                for (const sc of scrollables.slice(0, 2)) {
                  for (let step = 1; step <= 4 && !pick; step++) {
                    try { sc.scrollTop = step * 360; } catch (_s2) {}
                    await new Promise((r) => setTimeout(r, 320));
                    const moreImgs = getOvImgs();
                    ovImgTotal = Math.max(ovImgTotal, moreImgs.length);
                    pick = matchPick(moreImgs);
                  }
                  if (pick) break;
                  try { sc.scrollTop = 0; } catch (_s3) {}
                }
              }
              if (!pick && !giPosSetterFn) {
                // [v1.2.53 修复] 优先用唯一 8 位哈希(如 52b6442c / d245e0be) 与 vf_hash 搜索；严禁 22 字符截断碰撞不同行同名图，且仅当过滤结果唯一(filtered.length===1)或 matchPick 命中时才点击！
                const searchInp = ov.querySelector('input[type="text"], input[type="search"], input:not([type="file"])');
                if (searchInp && (normTarget || targetImg)) {
                  try {
                    const targetHash = isEndFrame ? (job.end_image_hash || "") : (job.ref_image_hash || "");
                    const rawDisp = String(targetImg?.displayName || targetImg?.name || targetImg?.fileName || "").trim();
                    const rawStem = String(targetName || "").replace(/\.[^.]+$/, "");
                    const hashM = String(targetName || "").match(/[0-9a-f]{8}/i);
                    const queries = [];
                    if (targetHash) queries.push(`vf_${targetHash}`);
                    if (hashM) queries.push(hashM[0]);
                    if (rawDisp) queries.push(rawDisp.replace(/\.[^.]+$/, ""));
                    if (rawStem) queries.push(rawStem);
                    const uniqQ = Array.from(new Set(queries.filter(Boolean)));
                    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
                    for (const q of uniqQ) {
                      if (setter) setter.call(searchInp, q);
                      else searchInp.value = q;
                      searchInp.dispatchEvent(new Event("input", { bubbles: true }));
                      searchInp.dispatchEvent(new Event("change", { bubbles: true }));
                      await new Promise((r) => setTimeout(r, 650));
                      const filtered = getOvImgs();
                      if (filtered.length >= 1) {
                        pick = matchPick(filtered) || (filtered.length === 1 ? filtered[0] : null);
                        if (pick) break;
                      }
                    }
                    if (!pick) {
                      if (setter) setter.call(searchInp, "");
                      else searchInp.value = "";
                      searchInp.dispatchEvent(new Event("input", { bubbles: true }));
                      searchInp.dispatchEvent(new Event("change", { bubbles: true }));
                      await new Promise((r) => setTimeout(r, 600));
                    }
                  } catch (_se) {}
                }
              }
              // [v1.2.36 铁锁] 严禁盲选浮层 imgs[0]（多图库中 imgs[0] 可能是其他行最新上传图如 R4_01 导致串图！），仅允许精准匹配或搜索过滤后唯一命中
              if (!pick && !sampleImgInfo) {
                sampleImgInfo = `ovSrc=${String(imgs[0].getAttribute("src") || "").slice(0, 55)},toks=${targetUrlTokens.length},hasInp=${Boolean(ov.querySelector('input:not([type="file"])'))},ovLen=${imgs.length},err=${lastSetFrameErr}`;
              }
              if (pick) break;
            }
            // [v1.2.31] 严禁在浮层未命中时去点主页面的 newDomImgs（会导致打开图片预览！）
            let clickDiag = "";
            if (pick) {
              // [v1.2.31] 严禁退化到主画廊 newDomImgs（会点开大图预览！）；仅限浮层内的卡片且兼容 9:16 竖版卡片高度(<=520)
              const cand = pick.closest('button, [role="button"], [role="option"], [role="menuitem"], [tabindex="0"]');
              let clickTarget = pick;
              if (cand) {
                const cr = cand.getBoundingClientRect ? cand.getBoundingClientRect() : { width: 0, height: 0 };
                if (cr.width > 0 && cr.height > 0 && cr.width <= 420 && cr.height <= 520) {
                  clickTarget = cand;
                }
              }
              try { clickTarget.scrollIntoView({ block: "center", inline: "center" }); } catch (_siv) {}
              await new Promise((r) => setTimeout(r, 150));
              const tr = clickTarget.getBoundingClientRect ? clickTarget.getBoundingClientRect() : { width: 0, height: 0 };
              clickDiag = `ct=${clickTarget.tagName}:${Math.round(tr.width)}x${Math.round(tr.height)}`;
              fireRealClick(clickTarget);
              clicked = true;
              await new Promise((r) => setTimeout(r, 500));
              // 若点击外层容器后浮层仍未关闭且图仍在，再直点 <img> 本体一次兜底
              if (pick.isConnected && clickTarget !== pick && document.querySelector(".cdk-overlay-pane")) {
                try { pick.scrollIntoView({ block: "center", inline: "center" }); } catch (_siv2) {}
                fireRealClick(pick);
                await new Promise((r) => setTimeout(r, 400));
              }
            }
            // [v1.2.54 终极通吃] 新版 Flow 前端浮层仅露 /asb/AEOJ... 无文件名且禁用文件名搜索时：
            // 逐个试探未缓存缩略图 -> 立刻读取 gi.firstFrame()/lastFrame() 精确 UUID 校验并永久缓存 src<->id 映射！
            // 绝不盲挂错图（非目标图立即 gi.clear() 清空槽位），命中目标 UUID 立刻停止，一次校准后同标签页毫秒级秒挂！
            if (!pick && overlays.length && !isEndFrame) {
              const cachedSrcSet = new Set(Object.values(window.__thinAsbSrcById || {}).map((u) => String(u || "").split("?")[0]));
              const probeOverlays = overlays;
              let probeRounds = 0;
              const maxProbeRounds = 1;
              const triedSrcs = new Set();
              let probeDiag = "";
              let firstMountedSnap = "";
              // [v1.2.61] 在点击第 1 张缩略图前快照 gi 所有可写 Signal，点击后立刻比对哪个 Signal 发生了变化及精确数据结构！
              const snapGiSigs = () => {
                const out = {};
                try {
                  for (const k of Object.keys(gi || {})) {
                    const v = gi[k];
                    if (typeof v === "function" && typeof v.set === "function") {
                      try { out[k] = JSON.stringify(v()); } catch (_se) { out[k] = "<unser>"; }
                    }
                  }
                } catch (_sge) {}
                return out;
              };
              const beforeSigs = snapGiSigs();
              while (!clicked && probeRounds < maxProbeRounds) {
                probeRounds++;
                const curOvs = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], mat-dialog-container, [role="listbox"], [role="menu"], [popover]:popover-open'))
                  .filter((el) => { const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null; return !r || (r.width >= 40 && r.height >= 40); })
                  .reverse();
                const getValidImgs = (root) => root ? Array.from(root.querySelectorAll("img")).filter((im) => {
                  const s = String(im.getAttribute("src") || "").trim();
                  if (!s || /\.svg(\?|$)|gstatic\.com|\/icons\//i.test(s)) return false;
                  const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
                  return !r || (r.width >= 24 && r.height >= 24);
                }) : [];
                let ov0 = curOvs.find((el) => getValidImgs(el).length > 0) || probeOverlays.find((el) => getValidImgs(el).length > 0);
                if (!ov0) {
                  await new Promise((r) => setTimeout(r, 650));
                  const curOvs2 = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], mat-dialog-container, [role="listbox"], [role="menu"], [popover]:popover-open'))
                    .filter((el) => { const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null; return !r || (r.width >= 40 && r.height >= 40); })
                    .reverse();
                  ov0 = curOvs2.find((el) => getValidImgs(el).length > 0) || probeOverlays.find((el) => getValidImgs(el).length > 0);
                }
                if (!ov0) { probeDiag += "noOvImg;"; break; }
                let candImgs = getValidImgs(ov0);
                let nextIm = candImgs.find((im) => {
                  const sNoQ = String(im.getAttribute("src") || "").split("?")[0];
                  return sNoQ && !triedSrcs.has(sNoQ) && !cachedSrcSet.has(sNoQ);
                }) || candImgs.find((im) => {
                  const sNoQ = String(im.getAttribute("src") || "").split("?")[0];
                  return sNoQ && !triedSrcs.has(sNoQ);
                });
                if (!nextIm) {
                  // [v1.2.57 修复] 重开浮层后 scrollTop 会归零，必须分段向下滚到第 8~20 张缩略图再找未试过的图！
                  const scs = [ov0, ...Array.from(ov0.querySelectorAll('*'))].filter((el) => {
                    try { return el.scrollHeight > el.clientHeight + 20 && el.clientHeight > 60; } catch (_s) { return false; }
                  });
                  for (const sc of scs.slice(0, 2)) {
                    for (let sp = 1; sp <= 8 && !nextIm; sp++) {
                      try { sc.scrollTop = sp * 360; } catch (_s2) {}
                      await new Promise((r) => setTimeout(r, 260));
                      candImgs = getValidImgs(ov0);
                      nextIm = candImgs.find((im) => {
                        const sNoQ = String(im.getAttribute("src") || "").split("?")[0];
                        return sNoQ && !triedSrcs.has(sNoQ) && !cachedSrcSet.has(sNoQ);
                      }) || candImgs.find((im) => {
                        const sNoQ = String(im.getAttribute("src") || "").split("?")[0];
                        return sNoQ && !triedSrcs.has(sNoQ);
                      });
                    }
                    if (nextIm) break;
                  }
                }
                if (!nextIm) { probeDiag += `end@${candImgs.length};`; break; }
                const nextSrc = String(nextIm.getAttribute("src") || "");
                const nextSrcNoQ = nextSrc.split("?")[0];
                triedSrcs.add(nextSrcNoQ);
                const candBtn = nextIm.closest('button, [role="button"], [role="option"], [role="menuitem"], [tabindex="0"]') || nextIm;
                try { candBtn.scrollIntoView({ block: "center", inline: "center" }); } catch (_ps) {}
                fireRealClick(candBtn);
                await new Promise((r) => setTimeout(r, 420));
                if (nextIm.isConnected && candBtn !== nextIm && document.querySelector(".cdk-overlay-pane")) {
                  fireRealClick(nextIm);
                  await new Promise((r) => setTimeout(r, 350));
                }
                const mountedId = getGiFirstId();
                if (mountedId) {
                  // [v1.2.63 自学习劫持] 点完第 1 张缩略图后，直接偷取 Flow 官方刚刚写入 gi.na() 的精确对象结构与 position 枚举值，
                  // 立刻清空并回填目标图的 UUID（先试 giPosSetterFn，再试 naSig.set 克隆体），0.5 秒精准直挂任意目标图！
                  if (!matchesImgObj(mountedId, targetImg, targetName, targetHashNow)) {
                    try {
                      const naSig = findGiNaSig();
                      const naCur = naSig ? naSig() : getGiMaList();
                      const sampleEntry = (Array.isArray(naCur) && naCur.length) ? naCur[0] : (typeof gi?.firstFrame === "function" ? gi.firstFrame() : null);
                      if (!firstMountedSnap) {
                        const m1ImCnt = countComposerImgsEarly();
                        const allBottomImgs = Array.from(document.querySelectorAll("img")).filter((im) => {
                          const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
                          const s = String(im.getAttribute("src") || "");
                          return r && r.top > (window.innerHeight * 0.65) && r.width >= 16 && s && !/\.svg/i.test(s);
                        }).length;
                        firstMountedSnap = `pos=[${lastPosDiag}]|m1Im=${m1ImCnt}|botIm=${allBottomImgs}|m1Id=${mountedId.slice(0,8)}`;
                      }
                      const learnedPos = sampleEntry ? (sampleEntry.position !== undefined ? sampleEntry.position : sampleEntry.fe) : undefined;
                      // 1) 若学到了官方 position 枚举值，先清空再用官方 giPosSetterFn 挂载目标图！
                      if (learnedPos !== undefined && giPosSetterFn) {
                        try { gi.clear(); } catch (_gc0) {}
                        await new Promise((r) => setTimeout(r, 180));
                        const okLearned = await attachViaGiPosSetter(targetImg, isEndFrame, learnedPos);
                        if (okLearned && matchesImgObj(getGiFirstId(), targetImg, targetName, targetHashNow)) {
                          clicked = true;
                          clickDiag = `learnedPos(${String(learnedPos)}):${getGiFirstId().slice(0, 8)}`;
                          break;
                        }
                      }
                      // 2) 若 giPosSetterFn 未生效，直接克隆 sampleEntry 替换 UUID 写入 naSig！
                      if (naSig && sampleEntry && typeof sampleEntry === "object") {
                        const oldIdStr = String(sampleEntry.id || sampleEntry.mediaId || mountedId);
                        const candTgtIds = [String(targetImg.primaryMediaId || ""), String(targetImg.id || "")].filter((v, i, a) => v && a.indexOf(v) === i);
                        for (const tid of candTgtIds) {
                          const cloned = JSON.parse(JSON.stringify(sampleEntry).split(oldIdStr).join(tid));
                          try { gi.clear(); } catch (_gc1) {}
                          await new Promise((r) => setTimeout(r, 150));
                          try { findSig((v) => v === "VIDEO_REFERENCES" || v === "VIDEO_FRAMES" || v === "IMAGE")?.set("VIDEO_FRAMES"); } catch (_gm1) {}
                          naSig.set([cloned]);
                          if (giPosSetterFn) { try { giPosSetterFn({ id: tid, position: isEndFrame ? "LAST_FRAME" : "FIRST_FRAME" }); } catch (_qp) {} }
                          await new Promise((r) => setTimeout(r, 450));
                          const pCnt = countComposerImgsEarly();
                          if (matchesImgObj(getGiFirstId(), targetImg, targetName, targetHashNow) && pCnt >= 1) {
                            clicked = true;
                            clickDiag = `clonedNa(${tid.slice(0, 8)},imgs=${pCnt})`;
                            break;
                          }
                        }
                        if (clicked) break;
                      }
                    } catch (_sl) {
                      firstMountedSnap += `|slErr=${String(_sl).slice(0, 60)}`;
                    }
                  }
                  window.__thinAsbSrcById[mountedId] = nextSrcNoQ;
                  cachedSrcSet.add(nextSrcNoQ);
                  if (matchesImgObj(mountedId, targetImg, targetName, targetHashNow)) {
                    clicked = true;
                    clickDiag = `probeHit#${probeRounds}:${mountedId.slice(0, 8)}`;
                    break;
                  }
                  probeDiag += `m${probeRounds}=${mountedId.slice(0, 6)};`;
                  // 非目标图：立刻清空槽位并重新打开[开始]浮层继续试下一张
                  try { gi.clear(); } catch (_gc) {}
                  await new Promise((r) => setTimeout(r, 260));
                  try { findSig((v) => v === "VIDEO_REFERENCES" || v === "VIDEO_FRAMES" || v === "IMAGE")?.set(targetMode); } catch (_gm) {}
                  await new Promise((r) => setTimeout(r, 150));
                  const freshBtns = collectPromptBtns();
                  const freshSlot = findSlotBtnFrom(freshBtns);
                  if (!freshSlot) { probeDiag += "noReopen;"; break; }
                  fireRealClick(freshSlot);
                  await new Promise((r) => setTimeout(r, 650));
                } else {
                  probeDiag += `noId#${probeRounds};`;
                  break;
                }
              }
              if (!clicked && probeDiag) {
                const allImgsNow = getAllImageItems();
                const tgtIdx = allImgsNow.findIndex((m) => m && String(m.id || "") === mid);
                const tgtNm = String(targetImg?.displayName || targetImg?.name || "?").slice(0, 26);
                const uuCnt = collectUuidsSafe(targetImg).size;
                clickDiag = `coll=${allImgsNow.length}@${tgtIdx}|u=${uuCnt}|nm=${tgtNm}|${firstMountedSnap}|p=${probeDiag.slice(0, 60)}`;
              }
              if (clicked) {
                // 校准命中后立即通过 Signal 恢复提示词/画幅/秒数/模型/数量=1（防止 gi.clear() 清空了提示词）
                await restoreAfterNativeAnimate();
              }
            }
            lastDomAttachDiag = `slot=${labelOf(slotBtn).slice(0, 12)},ov=${overlays.length},newImgs=${newDomImgs.length},ovImgs=${ovImgTotal},clicked=${clicked},${clickDiag},${sampleImgInfo}`;
            if (!clicked) {
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await new Promise((r) => setTimeout(r, 200));
            }
            return clicked;
          } catch (_e) {
            lastDomAttachDiag = "err:" + String(_e && _e.message ? _e.message : _e).slice(0, 50);
            return false;
          }
        };
        // 1. [v1.2.39/62 原生 Angular 零点击挂图优先] VIDEO_FRAMES 优先 animateImageFn(cR) 或新版 gi.qw({id,position})，毫秒级精准挂图
        if (targetMode === "VIDEO_FRAMES" && animateImageFn) {
          animateImageFn(foundImg);
          await new Promise((r) => setTimeout(r, 250));
          await restoreAfterNativeAnimate();
        } else if (targetMode === "VIDEO_FRAMES" && giPosSetterFn) {
          const okPos = await attachViaGiPosSetter(foundImg, false);
          if (!okPos) await tryDomAttachFrame(foundImg, job.ref_image_name, false);
        } else if (targetMode === "VIDEO_REFERENCES" && addRefFn) {
          addRefFn(foundImg);
          await new Promise((r) => setTimeout(r, 350));
          await restoreAfterNativeAnimate();
        } else if (bindFnSrc !== "DOM_ONLY" && !bindFnSrc.startsWith("GI_POS(")) {
          bindFn(foundImg);
        } else {
          await tryDomAttachFrame(foundImg, job.ref_image_name, false);
        }
        if (targetMode === "VIDEO_FRAMES") {
          for (let fw = 0; fw < 8; fw++) {
            await new Promise((r) => setTimeout(r, 250));
            if (matchesImgObj(getGiFirstId(), foundImg, job.ref_image_name, job.ref_image_hash)) break;
            if (fw === 2 || fw === 5) {
              if (animateImageFn) {
                animateImageFn(foundImg);
                await new Promise((r) => setTimeout(r, 200));
                await restoreAfterNativeAnimate();
              } else {
                forceSetGiFrames();
                if (!matchesImgObj(getGiFirstId(), foundImg, job.ref_image_name, job.ref_image_hash)) bindFn(foundImg);
              }
            }
          }
        }
        // 2. 确认首图后再挂第二张图（VIDEO_FRAMES 走首尾帧，VIDEO_REFERENCES 走 addRefFn 挂第二张参考素材）
        if (endImg) {
          await new Promise((r) => setTimeout(r, 350));
          if (targetMode === "VIDEO_FRAMES") {
            if (giPosSetterFn) {
              await attachViaGiPosSetter(endImg, true);
            } else {
              forceSetGiFrames();
            }
            await new Promise((r) => setTimeout(r, 250));
            if (!matchesImgObj(getGiLastId(), endImg, job.end_image_name, job.end_image_hash)) {
              await tryDomAttachFrame(endImg, job.end_image_name, true);
              await new Promise((r) => setTimeout(r, 350));
            }
          } else {
            if (addRefFn) {
              addRefFn(endImg);
              await new Promise((r) => setTimeout(r, 350));
              await restoreAfterNativeAnimate();
            } else {
              bindFn(endImg);
              await new Promise((r) => setTimeout(r, 250));
            }
          }
        }
        const expectedMinImgs = endImg ? 2 : 1;
        // 门禁：严格定位底部提示词输入框容器，绝不允许向上爬到包含页面素材网格(<img>)的大容器（防新开零视频窗口误把素材库图当成已挂参考图！）
        const isComposerSizedContainer = (el) => {
          if (!el || el === document.body || el === document.documentElement) return false;
          if (el.tagName === "MAIN" || el.tagName === "SECTION") return false;
          if (el.querySelector("video, flow-media-tile, flow-image-tile, flow-video-tile, flow-pending-tile")) return false;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (r && r.height > 0 && r.height > Math.max(480, window.innerHeight * 0.78)) return false;
          return true;
        };
        const findPromptBoxContainer = () => {
          const direct = document.querySelector("flow-prompt-box");
          if (direct) return direct;
          if (!editorEl) return null;
          const byClosest = editorEl.closest("flow-prompt-box, form, [class*='prompt-box'], [class*='promptBox'], [class*='composer']");
          if (byClosest && isComposerSizedContainer(byClosest)) return byClosest;
          // 向上最多找 4 层祖先，但严格限制容器高度与排除任何含素材网格/视频卡片的祖先
          let cur = editorEl.parentElement;
          let fallback = null;
          for (let i = 0; i < 4 && cur && cur !== document.body; i++) {
            if (!isComposerSizedContainer(cur)) break;
            if (cur.querySelector("button.generate-icon-button, button[aria-label*='生成'], button[aria-label*='Generate'], button[aria-label*='Create']")) {
              fallback = cur;
            }
            if (cur.querySelector("img") && fallback) {
              return cur;
            }
            cur = cur.parentElement;
          }
          return fallback || (byClosest && isComposerSizedContainer(byClosest) ? byClosest : editorEl.parentElement);
        };
        const trySetGiFrameDirectly = () => {
          forceSetGiFrames();
        };
        const getGiRefIds = () => {
          try {
            const refs = typeof gi?.references === "function" ? gi.references() : gi?.references;
            if (!Array.isArray(refs)) return [];
            return refs.map((x) => (x && x.id ? String(x.id) : "")).filter(Boolean);
          } catch (_e) { return []; }
        };
        const giHasFirstFrameProp = Boolean(gi && ("firstFrame" in gi || typeof gi.firstFrame === "function"));
        const giHasRefsProp = Boolean(gi && ("references" in gi || typeof gi.references === "function"));
        const checkGiAttachedState = () => {
          const curFirstId = getGiFirstId();
          const curLastId = getGiLastId();
          const refIds = getGiRefIds();
          const maIds = getGiMaList().map((x) => String(x?.id || x?.mediaId || "")).filter(Boolean);
          const allRefs = refIds.length ? refIds : maIds;
          if (targetMode === "VIDEO_FRAMES" && giHasFirstFrameProp) {
            // [v1.2.36 铁锁] VIDEO_FRAMES 模式下严禁空值或异图放行！首尾帧均必须严格通过 id/primaryMediaId/同哈希/同文件名核验
            const firstOk = matchesImgObj(curFirstId, foundImg, job.ref_image_name, job.ref_image_hash);
            const lastOk = !endImg || matchesImgObj(curLastId, endImg, job.end_image_name, job.end_image_hash);
            return { ok: firstOk && lastOk, firstOk, lastOk, curFirstId, curLastId, refCount: allRefs.length };
          }
          if (targetMode === "VIDEO_REFERENCES") {
            const firstOk = allRefs.some((id) => matchesImgObj(id, foundImg, job.ref_image_name, job.ref_image_hash));
            const lastOk = !endImg || allRefs.some((id) => matchesImgObj(id, endImg, job.end_image_name, job.end_image_hash));
            const refsOk = allRefs.length >= expectedMinImgs && firstOk && lastOk;
            return { ok: refsOk, firstOk, lastOk, curFirstId: allRefs[0] || "", curLastId: allRefs[1] || "", refCount: allRefs.length };
          }
          if (giHasFirstFrameProp || giHasRefsProp) {
            const anyOk = Boolean(curFirstId) || allRefs.length >= expectedMinImgs;
            return { ok: anyOk, firstOk: anyOk, lastOk: !endImg || Boolean(curLastId) || allRefs.length >= 2, curFirstId, curLastId, refCount: allRefs.length };
          }
          return { ok: true, firstOk: true, lastOk: true, curFirstId, curLastId, refCount: allRefs.length };
        };
        const getAttachedFrameImgs = (container) => {
          if (!container) return [];
          return Array.from(container.querySelectorAll("img")).filter((im) => {
            if (im.closest("header, nav, .cdk-overlay-pane, flow-media-tile, flow-image-tile, flow-video-tile, [class*='gallery'], [class*='asset-grid'], [class*='media-grid'], [class*='avatar'], [class*='profile'], [class*='account'], [class*='warning'], [class*='alert']")) return false;
            const src = String(im.getAttribute("src") || "").trim();
            if (!src || src.startsWith("data:image/svg")) return false;
            const cls = String(im.className || "");
            const pcls = String(im.parentElement?.className || "");
            if (/\.svg(\?|$)|\/icons\/|gstatic\.com|warning|alert|sphere|badge|googleusercontent\.com\/a\/|\/avatar|profile_pic|favicon|logo/i.test(src + " " + cls + " " + pcls)) return false;
            const alt = String(im.getAttribute("alt") || "").toLowerCase();
            if (/avatar|profile|account|logo|icon|warning|alert/.test(alt)) return false;
            const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
            // 输入框内参考图缩略图始终为小尺寸卡片(24px~180px)，排除大于 180px 的素材网格大图
            if (r && (r.width > 0 || r.height > 0) && (r.width < 24 || r.height < 24 || r.width > 180 || r.height > 180)) return false;
            return true;
          });
        };
        let boxEl = null;
        let attachedImgs = [];
        let giState = checkGiAttachedState();
        for (let w = 0; w < 18; w++) {
          await new Promise((r) => setTimeout(r, 400));
          boxEl = findPromptBoxContainer();
          if (boxEl && boxEl.querySelector("video")) {
            throw new Error("挂图门禁拦截：输入框内检测到视频而非图片，已中止提交");
          }
          attachedImgs = getAttachedFrameImgs(boxEl);
          giState = checkGiAttachedState();
          const nativeSigOk = giState.ok && Boolean(giState.curFirstId) && giState.refCount >= expectedMinImgs;
          if ((attachedImgs.length >= expectedMinImgs && giState.ok) || nativeSigOk) break;
          if (w === 1 || w === 5 || w === 10 || w === 14) {
            if (!giState.firstOk || !giState.lastOk) {
              forceSetGiFrames();
            }
            if (attachedImgs.length === 0 || !giState.firstOk) {
              const freshFirst = (foundImg && foundImg.id ? getAllImageItems().find((m) => m.id === foundImg.id) : null) || foundImg;
              if (targetMode === "VIDEO_FRAMES" && animateImageFn) {
                animateImageFn(freshFirst);
                await new Promise((r) => setTimeout(r, 200));
                await restoreAfterNativeAnimate();
              } else if (targetMode === "VIDEO_REFERENCES" && addRefFn) {
                addRefFn(freshFirst);
                await new Promise((r) => setTimeout(r, 250));
                await restoreAfterNativeAnimate();
              } else {
                bindFn(freshFirst);
                if (targetMode === "VIDEO_FRAMES") {
                  trySetGiFrameDirectly();
                  await tryDomAttachFrame(freshFirst, job.ref_image_name, false);
                }
              }
            }
            const firstReadyForEnd = targetMode === "VIDEO_REFERENCES"
              ? giState.firstOk
              : matchesImgObj(getGiFirstId(), foundImg);
            if (endImg && (attachedImgs.length < 2 || !giState.lastOk) && firstReadyForEnd) {
              await new Promise((r) => setTimeout(r, 250));
              const freshEnd = (endImg && endImg.id ? getAllImageItems().find((m) => m.id === endImg.id) : null) || endImg;
              if (targetMode === "VIDEO_FRAMES") {
                trySetGiFrameDirectly();
                await new Promise((r) => setTimeout(r, 200));
                if (!matchesImgObj(getGiLastId(), freshEnd)) {
                  await tryDomAttachFrame(freshEnd, job.end_image_name, true);
                }
              } else if (addRefFn) {
                addRefFn(freshEnd);
                await new Promise((r) => setTimeout(r, 250));
                await restoreAfterNativeAnimate();
              } else {
                bindFn(freshEnd);
              }
            }
          }
        }
        // 最终首尾帧防串图硬门禁：绝不允许尾帧图占据首帧槽位提交
        if (targetMode === "VIDEO_FRAMES" && endImg && foundImg && foundImg.id && endImg.id && String(foundImg.id) !== String(endImg.id)) {
          const finalFirstId = getGiFirstId();
          if (finalFirstId && finalFirstId === String(endImg.id)) {
            forceSetGiFrames();
            await new Promise((r) => setTimeout(r, 400));
          }
          if (getGiFirstId() && getGiFirstId() === String(endImg.id)) {
            throw new Error(`首尾帧防串图门禁拦截：首帧误挂为尾帧(${job.end_image_name})，已中止提交`);
          }
        }
        // [v1.2.32] 双轨不可绕过挂图硬门禁：当 Flow 内部 Signal(gi.firstFrame/ma) 严格非空且精准匹配目标图 ID(nativeSigOk) 时，兼容后台标签页 DOM 延迟渲染；否则必须 DOM+Signal 双通过！
        giState = checkGiAttachedState();
        let nativeSigOk = giState.ok && Boolean(giState.curFirstId) && giState.refCount >= expectedMinImgs;
        if (!nativeSigOk && (!boxEl || attachedImgs.length < expectedMinImgs || !giState.ok)) {
          await new Promise((r) => setTimeout(r, 1500));
          boxEl = findPromptBoxContainer();
          attachedImgs = getAttachedFrameImgs(boxEl);
          giState = checkGiAttachedState();
          nativeSigOk = giState.ok && Boolean(giState.curFirstId) && giState.refCount >= expectedMinImgs;
        }
        if (!nativeSigOk && (!boxEl || attachedImgs.length < expectedMinImgs || !giState.ok)) {
          const curModeVal = (() => { try { return typeof gi?.mode === "function" ? gi.mode() : gi?.mode; } catch (_e) { return "?"; } })();
          throw new Error(`[v1.2.39] 挂图硬门禁拦截：参考图未真正挂载 (domImgs=${attachedImgs.length}/${expectedMinImgs}, giOk=${giState.ok}, firstId=${giState.curFirstId || "EMPTY"}, lastId=${giState.curLastId || "EMPTY"}, refs=${giState.refCount}, mode=${curModeVal}, dom=${lastDomAttachDiag}, bind=${bindFnSrc.slice(0, 50)})`);
        }
      }

      // [v1.2.21] 提交前最后一道画幅强锁（Signal + DOM UI 兜底 + 硬门禁）：防止切模型/挂图后 Flow 悄悄重置回默认 LANDSCAPE(16:9)
      {
        const wantAr = isLandscape ? "LANDSCAPE" : "PORTRAIT";
        const wrongArRe = isLandscape
          ? /(9:16|竖屏|豎屏|纵向|縱向|直向|直式|portrait|세로)/i
          : /(16:9|横屏|橫屏|横向|橫向|landscape|가로)/i;
        const wantArRe = isLandscape
          ? /(16:9|横屏|橫屏|横向|橫向|landscape|가로)/i
          : /(9:16|竖屏|豎屏|纵向|縱向|直向|直式|portrait|세로)/i;

        // 1) Signal 强设（同时覆盖 gi.setAspectRatio 与任意含 LANDSCAPE/PORTRAIT 值的 signal）
        try {
          if (typeof gi.setAspectRatio === "function") {
            gi.setAspectRatio(wantAr);
          }
          for (const k of Object.keys(gi)) {
            const fn = gi[k];
            if (typeof fn === "function" && typeof fn.set === "function") {
              try {
                const v = fn();
                if (typeof v === "string" && /(LANDSCAPE|PORTRAIT)/i.test(v)) {
                  const prefix = v.replace(/(LANDSCAPE|PORTRAIT)/i, "");
                  const desired = prefix ? v.replace(/(LANDSCAPE|PORTRAIT)/i, wantAr) : wantAr;
                  if (v !== desired) fn.set(desired);
                }
              } catch (_e) {}
            }
          }
          await new Promise((r) => setTimeout(r, 250));
        } catch (_e) {}

        // 2) DOM UI 兜底：若 flow-prompt-box 内画幅按钮或设置胶囊仍显示反向画幅，点击切换到目标画幅（严禁误点左侧工具栏）
        try {
          const findWrongArBtn = () =>
            getSafeComposerBtns('button, [role="button"], [role="combobox"], [role="tab"]').find((b) => {
              const txt = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
              if (!txt || txt.length > 80) return false;
              return wrongArRe.test(txt) && !wantArRe.test(txt);
            });
          let arBtn = findWrongArBtn();
          if (arBtn) {
            arBtn.click();
            await new Promise((r) => setTimeout(r, 300));
            const arOpts = Array.from(
              document.querySelectorAll(
                '.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="radio"], [role="listbox"] [role="option"], [role="menu"] [role="menuitem"]'
              )
            );
            const targetOpt = arOpts.find((o) => {
              const t = ((o.innerText || "") + " " + (o.getAttribute("aria-label") || "")).trim();
              return wantArRe.test(t) && !wrongArRe.test(t);
            });
            if (targetOpt) {
              targetOpt.click();
              await new Promise((r) => setTimeout(r, 300));
            } else {
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await new Promise((r) => setTimeout(r, 150));
            }
          }
        } catch (_e) {}

        // 3) 提交前画幅硬门禁：若页面 UI 或内部 signal 仍为反向画幅，立即中止提交绝不烧积分
        const curArNow = String(typeof gi?.aspectRatio === "function" ? gi.aspectRatio() : (gi?.aspectRatio || "")).toUpperCase();
        const sigWrong = curArNow && (isLandscape ? /PORTRAIT/.test(curArNow) : /LANDSCAPE/.test(curArNow));
        const boxCheckAr = document.querySelector("flow-prompt-box") || document;
        const stillWrongBtn = Array.from(boxCheckAr.querySelectorAll('button, [role="button"], [role="combobox"], [role="tab"]')).find((b) => {
          const txt = ((b.innerText || "") + " " + (b.getAttribute("aria-label") || "")).trim();
          return txt && txt.length <= 80 && wrongArRe.test(txt) && !wantArRe.test(txt);
        });
        if (sigWrong || stillWrongBtn) {
          const btnTxt = stillWrongBtn ? ((stillWrongBtn.innerText || "") + " " + (stillWrongBtn.getAttribute("aria-label") || "")).trim().slice(0, 40) : "";
          throw new Error(
            `[v1.2.21] 画幅门禁拦截：目标为 ${isLandscape ? "16:9 横版(LANDSCAPE)" : "9:16 竖版(PORTRAIT)"}，但当前状态仍为反向 (sig=${curArNow || "none"}, ui=${btnTxt || "ok"})，已中止提交`
          );
        }
      }

      // 余额/积分 + 异常活动风控门禁：提交前检测页面是否已提示积分不足或异常活动
      const hasRiskControlBanner = () => {
        const nodes = document.querySelectorAll('[role="alert"], [role="dialog"], mat-dialog-container, .cdk-overlay-pane, snack-bar-container, simple-snack-bar, mat-snack-bar-container, .mat-mdc-snack-bar-label');
        for (const n of nodes) {
          const txt = (n.innerText || "").trim();
          if (/异常活动|異常活動|不尋常的活動|unusual activity|we noticed some unusual|actividad inusual|actividad sospechosa|suspicious activity|too many requests|demasiadas solicitudes|rate limit|l[ií]mite de velocidad|temporarily unavailable|暂时无法|暫時無法|暫時無法處理/i.test(txt)) {
            return txt.slice(0, 80);
          }
        }
        return "";
      };
      const preRiskErr = hasRiskControlBanner();
      if (preRiskErr) {
        throw new Error(`触发异常活动风控，自动熔断冷却当前浏览器: ${preRiskErr}`);
      }
      const hasNoCreditsBanner = () => {
        const nodes = document.querySelectorAll('[role="alert"], [role="dialog"], mat-dialog-container, snack-bar-container, simple-snack-bar, mat-snack-bar-container, .mat-mdc-snack-bar-label');
        for (const n of nodes) {
          const txt = (n.innerText || "").trim();
          if (/out of credits|run out of|not enough credits|insufficient credits|no credits|\b0\s*credits\b|monthly limit|daily limit|sin cr[eé]ditos|cr[eé]ditos insuficientes|no tienes suficientes cr[eé]ditos|积分不足|積分不足|余额不足|餘額不足|额度不足|額度不足|点数不足|點數不足|无法执行此操作|無法執行此操作|沒有剩餘|没有剩余|已用完|已耗尽/i.test(txt)) {
            return txt.slice(0, 80);
          }
        }
        return "";
      };
      const preCreditErr = hasNoCreditsBanner();
      if (preCreditErr) {
        throw new Error(`积分不足(< 本镜(${job.seconds || 8}s)所需积分)，自动跳过当前浏览器: ${preCreditErr}`);
      }

      // [v1.2.12] DRY_RUN 只读诊断模式：绝不点击提交（保证 0 扣分），回传完整 DOM/gi 诊断 JSON
      if (job.dry_run) {
        const boxNow = document.querySelector("flow-prompt-box") || (editorEl ? editorEl.closest("flow-prompt-box, form, [class*='prompt'], [class*='composer']") : null) || (editorEl ? editorEl.parentElement : null);
        const imgsInfo = boxNow ? Array.from(boxNow.querySelectorAll("img")).map((im) => {
          const r = im.getBoundingClientRect ? im.getBoundingClientRect() : { width: 0, height: 0 };
          return {
            src: String(im.getAttribute("src") || "").slice(0, 90),
            alt: String(im.getAttribute("alt") || "").slice(0, 40),
            cls: String(im.className || "").slice(0, 40),
            pcls: String(im.parentElement?.className || "").slice(0, 40),
            w: Math.round(r.width),
            h: Math.round(r.height),
          };
        }) : [];
        const btnsInfo = boxNow ? Array.from(boxNow.querySelectorAll('button, [role="button"], [role="combobox"]')).map((b) => (b.getAttribute("aria-label") || (b.innerText || "").trim()).replace(/\s+/g, " ").slice(0, 28)).filter(Boolean).slice(0, 25) : [];
        const giDump = {};
        try {
          for (const k of Object.keys(gi || {})) {
            const v = gi[k];
            if (typeof v === "function" && v.length === 0) {
              try {
                const val = v();
                if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") giDump[k] = val;
                else if (Array.isArray(val)) giDump[k] = `Array(${val.length})`;
                else if (val && typeof val === "object") giDump[k] = val.id ? `Obj(id=${String(val.id).slice(0, 16)})` : `Obj(${Object.keys(val).slice(0, 4).join(",")})`;
              } catch (_e) {}
            }
          }
        } catch (_e) {}
        const diag = {
          hasFlowPromptBoxTag: !!document.querySelector("flow-prompt-box"),
          boxTag: boxNow ? `${boxNow.tagName}.${String(boxNow.className || "").slice(0, 40)}` : "null",
          imgs: imgsInfo,
          btns: btnsInfo,
          gi: giDump,
          pendingTilesNow: document.querySelectorAll("flow-pending-tile").length,
        };
        report(job.job_id, "failed", "[DRY_RUN_DIAG] " + JSON.stringify(diag));
        return;
      }

      // [v1.2.11] 提交前最后一道 x1 数量硬门禁：若页面按钮仍显示 x2/x3/x4，绝不点击提交防烧积分！
      try {
        const boxCheckCnt = document.querySelector("flow-prompt-box") || document;
        const badCntBtn = Array.from(boxCheckCnt.querySelectorAll('button, [role="button"], [role="combobox"]'))
          .find((b) => /\bx\s*[234]\b/i.test((b.innerText || "").trim()));
        if (badCntBtn) {
          throw new Error(`[v1.2.11] 数量硬门禁拦截：检测到当前生成数量为 (${(badCntBtn.innerText || "").trim().slice(0, 20)}) 而非 x1，已中止提交防烧积分！`);
        }
      } catch (cntErr) {
        if (String(cntErr && cntErr.message || "").includes("数量硬门禁拦截")) throw cntErr;
      }

      // 提示词已在挂图前写入并校验，此处无需重复覆盖 promptSig
      // [v1.2.31] 提交前最终二次挂图硬门禁：防止切画幅(aspectRatio)或 UI 重绘悄悄清空已挂参考图导致裸文烧积分！
      if (job.ref_image_name) {
        const finalBox = document.querySelector("flow-prompt-box")
          || (editorEl ? editorEl.closest("flow-prompt-box, form, [class*='prompt-box'], [class*='promptBox'], [class*='composer']") : null)
          || (() => {
            if (!editorEl) return null;
            let cur = editorEl.parentElement;
            for (let i = 0; i < 4 && cur && cur !== document.body; i++) {
              const r = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
              if (r && r.height > Math.max(480, window.innerHeight * 0.78)) break;
              if (cur.querySelector("img") && !cur.querySelector("video, flow-media-tile, flow-image-tile, flow-video-tile")) return cur;
              cur = cur.parentElement;
            }
            return editorEl.parentElement?.parentElement || null;
          })();
        const finalDomImgs = finalBox
          ? Array.from(finalBox.querySelectorAll("img")).filter((im) => {
              if (im.closest("header, nav, .cdk-overlay-pane, flow-media-tile, flow-image-tile, flow-video-tile, [class*='gallery'], [class*='avatar'], [class*='profile'], [class*='warning'], [class*='alert']")) return false;
              const src = String(im.getAttribute("src") || "").trim();
              if (!src || src.startsWith("data:image/svg") || /\.svg(\?|$)|\/icons\/|gstatic\.com|googleusercontent\.com\/a\/|\/avatar|logo/i.test(src)) return false;
              const r = im.getBoundingClientRect ? im.getBoundingClientRect() : null;
              return !r || (r.width >= 24 && r.height >= 24 && r.width <= 180 && r.height <= 180);
            })
          : [];
        const finalFirst = (() => {
          try {
            const f = typeof gi?.firstFrame === "function" ? gi.firstFrame() : gi?.firstFrame;
            if (f && (f.id || f.mediaId)) return String(f.id || f.mediaId);
            const arr = (typeof gi?.na === "function" && Array.isArray(gi.na()) && gi.na().length) ? gi.na()
              : ((typeof gi?.ma === "function" && Array.isArray(gi.ma()) && gi.ma().length) ? gi.ma() : []);
            if (arr.length) return String(arr[0]?.id || arr[0]?.mediaId || "");
            return "";
          } catch (_e) { return ""; }
        })();
        const finalRefs = (() => {
          try {
            const r = typeof gi?.references === "function" ? gi.references() : gi?.references;
            if (Array.isArray(r) && r.length) return r.length;
            if (typeof gi?.na === "function" && Array.isArray(gi.na()) && gi.na().length) return gi.na().length;
            if (typeof gi?.ma === "function" && Array.isArray(gi.ma()) && gi.ma().length) return gi.ma().length;
            return 0;
          } catch (_e) { return 0; }
        })();
        const needCount = job.end_image_name ? 2 : 1;
        const giHasAnyProp = Boolean(gi && ("firstFrame" in gi || typeof gi.firstFrame === "function" || "references" in gi || typeof gi.references === "function" || typeof gi.ma === "function" || typeof gi.na === "function"));
        const finalNativeSigOk = Boolean(finalFirst) && finalRefs >= needCount;
        const giStillOk = !giHasAnyProp || Boolean(finalFirst) || finalRefs >= needCount;
        if (!finalNativeSigOk && (finalDomImgs.length < needCount || !giStillOk)) {
          throw new Error(`[v1.2.32] 提交前最终挂图硬门禁拦截：切画幅/重绘后参考图丢失 (dom=${finalDomImgs.length}/${needCount}, firstId=${finalFirst || "EMPTY"}, refs=${finalRefs})，已中止提交防烧积分！`);
        }
      }
      // [v1.2.68] 提交前最终提示词保底恢复：防止任何 gi.clear() 或切画幅把提示词清空导致生成按钮 disabled！
      try {
        if (promptSig && targetPrompt) {
          const curP = promptSig();
          const pKeyNow = curP && typeof curP === "object" ? Object.keys(curP)[0] : "";
          const curArr = pKeyNow && Array.isArray(curP[pKeyNow]) ? curP[pKeyNow] : [];
          if (pKeyNow && (!curArr.length || !String(curArr[0]?.content || "").includes(snippet.slice(0, 12)))) {
            promptSig.set({ [pKeyNow]: [{ type: "text", content: targetPrompt }] });
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      } catch (_pr) {}
      await new Promise((r) => setTimeout(r, 200));

      // 提交前记录已存在的视频生成中卡片（flow-pending-tile）与视频卡片节点引用集合，用于提交后真实新增校验
      const prePendingNodes = new Set(Array.from(document.querySelectorAll("flow-pending-tile")));
      const preVideoNodes = new Set(Array.from(document.querySelectorAll("flow-video-tile, flow-media-tile")));

      snapshotDomVideos();
      pendingQueue.push({
        jobId: job.job_id,
        uniqueSnippet: extractUniqueSnippet(job.prompt),
        asciiSnippets: extractAsciiDialogueSnippets(job.prompt),
        ts: Date.now(),
      });
      if (pBox && typeof pBox.submit === "function") {
        currentSubmittingJobId = job.job_id;
        try {
          pBox.submit({ isTrusted: true });
        } finally {
          setTimeout(() => {
            if (currentSubmittingJobId === job.job_id) currentSubmittingJobId = "";
          }, 4000);
        }
      } else {
        const genBtn = document.querySelector('button.generate-icon-button, button[aria-label="开始生成"], button[aria-label*="Generate"], button[aria-label*="Create"]');
        if (genBtn && typeof genBtn.click === "function") {
          currentSubmittingJobId = job.job_id;
          try {
            genBtn.click();
          } finally {
            setTimeout(() => {
              if (currentSubmittingJobId === job.job_id) currentSubmittingJobId = "";
            }, 4000);
          }
        } else {
          throw new Error("找不到 promptBoxInstance.submit 或生成按钮");
        }
      }
      let postCreditErr = "";
      let postRiskErr = "";
      let postPolicyErr = "";
      let sawNewPendingTile = false;
      let sawNewTileAt = 0;
      let triedBtnFallback = false;
      const postWaitStart = Date.now();
      // 按真实墙钟时长上限(16s)轮询，防止后台标签页 setTimeout 节流导致拖成 3~14 分钟触发 180s 止损；
      // 同时结合网络拦截 submittedByNetJobIds / completedJobIds 共同确认已真实提交，避免已扣费生成却误报失败丢弃收割
      while (Date.now() - postWaitStart < 16000) {
        await new Promise((r) => setTimeout(r, 500));
        if (completedJobIds.has(job.job_id)) {
          return;
        }
        postRiskErr = hasRiskControlBanner();
        if (postRiskErr) break;
        postCreditErr = hasNoCreditsBanner();
        if (!postCreditErr) {
          const liveAlertNow = Array.from(document.querySelectorAll('[role="alert"], [role="dialog"], snack-bar-container, simple-snack-bar, mat-snack-bar-container, .mat-mdc-snack-bar-label')).map((n) => (n.innerText || "").trim()).join(" ");
          if (/知名人士|公众人物|公眾人物|prominent people|public figure|violates our policies|违反.*政策|違反.*政策/i.test(liveAlertNow)) {
            postPolicyErr = "触发政策/知名人士拦截";
            break;
          }
          if (/异常活动|異常活動|不尋常的活動|unusual activity|we noticed some unusual|actividad inusual|actividad sospechosa|suspicious activity|too many requests|demasiadas solicitudes|rate limit|l[ií]mite de velocidad|temporarily unavailable|暂时无法|暫時無法|暫時無法處理/i.test(liveAlertNow)) {
            postRiskErr = "检测到异常活动风控提示";
            break;
          }
          if (/点数不足|點數不足|积分不足|積分不足|无法执行此操作|無法執行此操作|not enough credits|insufficient credits|out of credits|sin cr[eé]ditos|cr[eé]ditos insuficientes/i.test(liveAlertNow)) {
            postCreditErr = `点数/积分不足(< 本镜(${job.seconds || 8}s)所需积分)`;
          }
        }
        if (postCreditErr) break;
        if (!sawNewPendingTile) {
          const curPending = Array.from(document.querySelectorAll("flow-pending-tile"));
          const curVideos = Array.from(document.querySelectorAll("flow-video-tile, flow-media-tile"));
          if (
            submittedByNetJobIds.has(job.job_id) ||
            curPending.some((el) => !prePendingNodes.has(el)) ||
            curVideos.some((el) => !preVideoNodes.has(el))
          ) {
            sawNewPendingTile = true;
            sawNewTileAt = Date.now();
          } else if (!triedBtnFallback && Date.now() - postWaitStart >= 2500) {
            // 若 pBox.submit() 静默空跑（既无网络请求 UUID 也无新卡片），2.5s 后补点一次物理生成按钮兜底
            triedBtnFallback = true;
            const fbBtn = document.querySelector('button.generate-icon-button, button[aria-label="开始生成"], button[aria-label*="Generate"], button[aria-label*="Create"]');
            if (fbBtn && !fbBtn.disabled && fbBtn.getAttribute("aria-disabled") !== "true") {
              currentSubmittingJobId = job.job_id;
              try { fbBtn.click(); } catch (_fbErr) {}
            }
          }
        }
        // 已检测到新视频生成卡片或网络提交 UUID，再观察 1.5s 确认无延迟弹出的扣费失败提示即可放行
        if (sawNewPendingTile && Date.now() - sawNewTileAt >= 1500) {
          break;
        }
      }
      if (completedJobIds.has(job.job_id)) {
        return;
      }
      if (!sawNewPendingTile && submittedByNetJobIds.has(job.job_id)) {
        sawNewPendingTile = true;
      }
      if (postPolicyErr) {
        throw new Error(`平台政策/知名人士拦截(未扣费): ${postPolicyErr}`);
      }
      if (postRiskErr) {
        throw new Error(`触发异常活动风控，自动熔断冷却当前浏览器: ${postRiskErr}`);
      }
      if (postCreditErr) {
        throw new Error(`积分不足(< 本镜(${job.seconds || 8}s)所需积分)，自动跳过当前浏览器: ${postCreditErr}`);
      }
      if (!sawNewPendingTile) {
        throw new Error("未产生新生成卡片：提交后 16s 内未检测到新 flow-pending-tile 或网络提交回执，暂标失败待核查");
      }
      report(job.job_id, "submitted");
    } catch (err) {
      const idx = pendingQueue.findIndex((q) => q.jobId === job.job_id);
      if (idx >= 0) pendingQueue.splice(idx, 1);
      report(job.job_id, "failed", String(err.message || err));
    }
  });
})();

// ============================================================================
// [FlowThinBridge] Flow 0-credit Image Gen helper (Nano Banana + =s0 high-res)
// Isolated read-only/DOM-helper namespace; zero impact on video submit path.
// Inspired by FlowCue v2.1.65 injects/ui.js (lines 12747-12820). Zero focus-steal.
// ============================================================================
(function () {
  if (typeof window === "undefined" || window.__flowThinImageGen) return;

  const FLOW_IMAGE_MODEL_NAMES = {
    nano_banana_3: "Nano Banana 3",
    nano_banana_2_1: "Nano Banana 2.1",
    nano_banana_2_lite: "Nano Banana 2 Lite",
  };

  function extractMediaId(img) {
    if (!img) return "";
    const direct = String(img.getAttribute?.("data-media-id") || "").trim();
    if (direct) return direct;
    const src = String(img.currentSrc || img.src || "").trim();
    const mAsb = src.match(/\/asb\/([a-zA-Z0-9_-]+)/);
    return mAsb ? mAsb[1] : "";
  }

  function normalizeBaseSrc(src) {
    const s = String(src || "").trim();
    if (!s) return "";
    return s.split("?")[0].replace(/=[a-zA-Z0-9_-]+$/, "");
  }

  function buildHighResCandidateUrls(rawSrc) {
    const src = String(rawSrc || "").trim();
    if (!src) return [];
    const cands = [];
    const add = (u) => {
      if (u && !cands.includes(u)) cands.push(u);
    };
    if (/\/asb\/|googleusercontent\.com/i.test(src)) {
      const stripped = src.replace(/=[a-zA-Z0-9_-]+(?=(?:\?|$))/, "");
      if (stripped !== src) {
        add(`${stripped}=s0`);
        add(`${stripped}=s2048`);
      }
    }
    add(src);
    return cands;
  }

  function collectImageTiles() {
    const imgs = Array.from(
      document.querySelectorAll(
        "flow-image-tile img, flow-tile-container img.fluid-image, flow-tile-container img[data-media-id], img.fluid-image[data-media-id]"
      )
    );
    const out = [];
    const seen = new Set();
    for (const img of imgs) {
      if (!img || !img.isConnected || seen.has(img)) continue;
      seen.add(img);
      if (img.closest("flow-prompt-box, .base-prompt-box, flow-ingredient-bar, .cdk-overlay-container")) {
        continue;
      }
      const src = String(img.currentSrc || img.src || "").trim();
      if (!src || src.startsWith("data:image/svg")) continue;
      const mediaId = extractMediaId(img);
      const baseSrc = normalizeBaseSrc(src);
      out.push({
        mediaId,
        baseSrc,
        src,
        highResUrls: buildHighResCandidateUrls(src),
      });
    }
    return out;
  }

  function snapshotTileIds() {
    const ids = new Set();
    for (const t of collectImageTiles()) {
      ids.add(t.mediaId || t.baseSrc);
    }
    return ids;
  }

  function findNewTiles(beforeSet) {
    const prev = beforeSet instanceof Set ? beforeSet : new Set();
    return collectImageTiles().filter((t) => !prev.has(t.mediaId || t.baseSrc));
  }

  window.__flowThinImageGen = {
    MODEL_NAMES: FLOW_IMAGE_MODEL_NAMES,
    extractMediaId,
    normalizeBaseSrc,
    buildHighResCandidateUrls,
    collectImageTiles,
    snapshotTileIds,
    findNewTiles,
  };
})();
