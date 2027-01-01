(function () {
  "use strict";
  if (window.self !== window.top) return;
  if (location.hostname !== "gemini.google.com" || !location.pathname.startsWith("/agent")) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const JOB_TIMEOUT_MS = 180000;
  const MIN_MP4_BYTES = 50000;
  const MAX_GEMINI_VIDEO_BYTES = 100 * 1024 * 1024;

  function isAllowedGoogleMediaUrl(rawUrl) {
    try {
      const u = new URL(String(rawUrl || ""));
      if (u.protocol !== "https:") return false;
      if (u.username || u.password) return false;
      if (u.port && u.port !== "443") return false;
      const h = u.hostname.toLowerCase();
      return (
        h === "googleusercontent.com" || h.endsWith(".googleusercontent.com") ||
        h === "googlevideo.com" || h.endsWith(".googlevideo.com") ||
        h === "google.com" || h.endsWith(".google.com") ||
        h === "gstatic.com" || h.endsWith(".gstatic.com") ||
        h === "googleapis.com" || h.endsWith(".googleapis.com") ||
        h === "flow-content.google" || h.endsWith(".flow-content.google") ||
        h === "labs.google" || h.endsWith(".labs.google")
      );
    } catch (_e) {
      return false;
    }
  }

  function isFetchableVideoUrl(rawUrl) {
    const s = String(rawUrl || "");
    return s.startsWith("blob:") || isAllowedGoogleMediaUrl(s);
  }

  let activeJob = null;
  let scanning = false;
  let submitting = false;

  const REFUSAL_RE = /(无法生成|不能生成|违反.{0,6}(政策|准则|规定)|我无法创建|i can['’]t (generate|create|make)|cannot (generate|create|make) (this|that|a) video|against (our|my) (policy|guidelines)|violates (our|my) (policy|guidelines))/i;

  function report(payload) {
    try {
      window.postMessage({ type: "THIN_PAGE_REPORT", payload }, location.origin);
    } catch (_e) {}
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  function collectVideoUrls() {
    const urls = new Set();
    const vids = document.querySelectorAll("video");
    for (const v of vids) {
      const s = v.currentSrc || v.src || "";
      if (s && isFetchableVideoUrl(s)) urls.add(s);
      const srcs = v.querySelectorAll("source");
      for (const src of srcs) {
        const u = src.src || "";
        if (u && isFetchableVideoUrl(u)) urls.add(u);
      }
    }
    const links = document.querySelectorAll("a[download], a[href*='googlevideo.com'], a[href*='googleusercontent.com'], a[href*='flow-content.google']");
    for (const a of links) {
      const h = a.href || "";
      if (h && isFetchableVideoUrl(h) && /video|\.mp4|googlevideo|flow-content|download/i.test(h + " " + (a.getAttribute("download") || ""))) {
        urls.add(h);
      }
    }
    return urls;
  }

  function snapshotResponseCount() {
    return document.querySelectorAll("model-response, [data-message-author-role='model'], .model-response-text, message-content").length;
  }

  function getLatestModelText(prevCount) {
    const nodes = document.querySelectorAll("model-response, [data-message-author-role='model'], .model-response-text, message-content");
    if (!nodes.length || nodes.length <= prevCount) return "";
    const last = nodes[nodes.length - 1];
    return (last && last.innerText ? last.innerText : "").trim();
  }

  function findComposer() {
    const selectors = [
      'rich-textarea div[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'textarea[placeholder]',
      'textarea',
    ];
    for (const sel of selectors) {
      const list = Array.from(document.querySelectorAll(sel));
      const hit = list.find((el) => isVisible(el) && !el.closest('[aria-hidden="true"]'));
      if (hit) return hit;
    }
    return null;
  }

  function findSendButton() {
    const selectors = [
      'button.send-button',
      'button[data-test-id="send-button"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="发送"]',
      'button[aria-label*="傳送"]',
      'button[aria-label*="Enviar"]',
      'button[aria-label*="Submit"]',
      'button[type="submit"]',
    ];
    for (const sel of selectors) {
      const list = Array.from(document.querySelectorAll(sel));
      const hit = list.find((b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
      if (hit) return hit;
    }
    return null;
  }

  function readComposerText(el) {
    if (!el) return "";
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return (el.value || "").trim();
    return (el.innerText || el.textContent || "").trim();
  }

  function sanitizeFileName(rawName, ext) {
    const base = String(rawName || "")
      .replace(/^.*[\\/]/, "")
      .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
      .replace(/\.\.+/g, ".")
      .trim()
      .slice(0, 120);
    return base || ("ref_image" + ext);
  }

  function b64ToFile(b64, mime, fileName) {
    const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const safeMime = mime || "image/jpeg";
    const ext = safeMime.includes("png") ? ".png" : safeMime.includes("webp") ? ".webp" : ".jpg";
    const name = sanitizeFileName(fileName, ext);
    return new File([bytes], name, { type: safeMime, lastModified: Date.now() });
  }

  function countAttachmentPreviews() {
    return document.querySelectorAll(
      'img[src^="blob:"], img[src^="data:image/"], [data-test-id*="image-preview"], .attachment-preview, .file-preview, uploader-file-preview'
    ).length;
  }

  async function attachRefImage(composer, job) {
    if (!job.ref_image_b64) return true;
    const beforeCount = countAttachmentPreviews();
    const file = b64ToFile(job.ref_image_b64, job.ref_image_mime, job.image_name || "");

    // 1. Prefer <input type="file"> via DataTransfer (no dialog, no focus steal)
    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const targetInput = fileInputs.find((inp) => {
      const acc = (inp.accept || "").toLowerCase();
      return !acc || acc.includes("image") || acc.includes("*");
    });
    if (targetInput) {
      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        targetInput.files = dt.files;
        targetInput.dispatchEvent(new Event("change", { bubbles: true }));
        for (let i = 0; i < 16; i++) {
          await sleep(400);
          if (countAttachmentPreviews() > beforeCount) return true;
        }
      } catch (_e) {}
    }

    // 2. Fallback: background DataTransfer ClipboardEvent paste on composer
    if (composer) {
      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        const pasteEvt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        composer.dispatchEvent(pasteEvt);
        for (let i = 0; i < 16; i++) {
          await sleep(400);
          if (countAttachmentPreviews() > beforeCount) return true;
        }
      } catch (_e) {}
    }
    return countAttachmentPreviews() > beforeCount;
  }

  async function insertPromptText(composer, promptText) {
    const text = String(promptText || "").trim();
    if (!composer || !text) return false;

    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      try {
        const proto = composer.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(composer, text);
        else composer.value = text;
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        composer.dispatchEvent(new Event("change", { bubbles: true }));
        return readComposerText(composer).length > 0;
      } catch (_e) {
        return false;
      }
    }

    // Contenteditable: try background DataTransfer paste first (no focus steal)
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const pasteEvt = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      composer.dispatchEvent(pasteEvt);
      await sleep(200);
      if (readComposerText(composer).length >= Math.min(8, text.length)) return true;
    } catch (_e) {}

    // Fallback: direct textContent + input event
    try {
      composer.textContent = text;
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      await sleep(200);
      if (readComposerText(composer).length >= Math.min(8, text.length)) return true;
    } catch (_e) {}

    return false;
  }

  async function execJob(job) {
    if (submitting) return;
    submitting = true;
    try {
      const composer = findComposer();
      if (!composer) {
        report({
          job_id: job.job_id,
          status: "failed",
          error: "Gemini Agent 页面未找到输入框",
          prompt: job.prompt || "",
          clip_name: job.clip_name || "",
        });
        return;
      }

      const prevVideos = collectVideoUrls();
      const prevRespCount = snapshotResponseCount();

      if (job.ref_image_b64) {
        const imgOk = await attachRefImage(composer, job);
        if (!imgOk) {
          report({
            job_id: job.job_id,
            status: "failed",
            error: "门禁拦截: Gemini Agent 参考图未成功挂载，防误扣中止",
            prompt: job.prompt || "",
            clip_name: job.clip_name || "",
          });
          return;
        }
        await sleep(800);
      }

      const textOk = await insertPromptText(composer, job.prompt || "");
      if (!textOk) {
        report({
          job_id: job.job_id,
          status: "failed",
          error: "Gemini Agent 填入提示词失败",
          prompt: job.prompt || "",
          clip_name: job.clip_name || "",
        });
        return;
      }

      await sleep(300);
      const sendBtn = findSendButton();
      if (sendBtn) {
        sendBtn.click();
      } else {
        composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      }

      await sleep(500);
      activeJob = {
        job_id: job.job_id,
        prompt: job.prompt || "",
        clip_name: job.clip_name || "",
        startedAt: Date.now(),
        prevVideos,
        prevRespCount,
        harvesting: false,
      };
      report({
        job_id: job.job_id,
        status: "submitted",
        prompt: job.prompt || "",
        clip_name: job.clip_name || "",
      });
    } catch (err) {
      report({
        job_id: job.job_id,
        status: "failed",
        error: "Gemini Agent 提交异常: " + String(err && err.message ? err.message : err),
        prompt: job.prompt || "",
        clip_name: job.clip_name || "",
      });
    } finally {
      submitting = false;
    }
  }

  function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function tryFetchMp4Base64(url) {
    if (!isFetchableVideoUrl(url)) return "";
    try {
      const opts = url.startsWith("blob:") ? {} : { credentials: "include", redirect: "follow" };
      const resp = await fetch(url, opts);
      if (!resp.ok) return "";
      if (resp.url && !url.startsWith("blob:") && !isAllowedGoogleMediaUrl(resp.url)) return "";
      const rawCt = (resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (rawCt && !rawCt.startsWith("video/") && rawCt !== "application/octet-stream") return "";
      const contentLen = Number(resp.headers.get("content-length") || 0);
      if (contentLen > 0 && contentLen > MAX_GEMINI_VIDEO_BYTES) return "";
      const buf = await resp.arrayBuffer();
      if (buf.byteLength < MIN_MP4_BYTES || buf.byteLength > MAX_GEMINI_VIDEO_BYTES) return "";
      const bytes = new Uint8Array(buf);
      const hasFtyp = bytes.length > 16 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
      if (!hasFtyp) return "";
      return bytesToBase64(bytes);
    } catch (_e) {
      return "";
    }
  }

  async function scanDomForCompletion() {
    if (!activeJob || scanning || activeJob.harvesting) return;
    scanning = true;
    try {
      const job = activeJob;
      const curUrls = collectVideoUrls();
      let newUrl = "";
      for (const u of curUrls) {
        if (!job.prevVideos.has(u)) {
          newUrl = u;
          break;
        }
      }

      if (newUrl) {
        job.harvesting = true;
        const b64 = await tryFetchMp4Base64(newUrl);
        const safeUrl = isAllowedGoogleMediaUrl(newUrl) ? newUrl : "";
        if (!b64 && !safeUrl) {
          job.harvesting = false;
          job.prevVideos.add(newUrl);
          return;
        }
        activeJob = null;
        report({
          job_id: job.job_id,
          status: "completed",
          video_url: safeUrl,
          video_b64: b64 || undefined,
          prompt: job.prompt,
          clip_name: job.clip_name,
        });
        return;
      }

      const latestTxt = getLatestModelText(job.prevRespCount);
      if (latestTxt && REFUSAL_RE.test(latestTxt)) {
        activeJob = null;
        report({
          job_id: job.job_id,
          status: "failed",
          error: "Gemini Agent 拒审/无法生成: " + latestTxt.slice(0, 140),
          prompt: job.prompt,
          clip_name: job.clip_name,
        });
        return;
      }

      if (Date.now() - job.startedAt > JOB_TIMEOUT_MS) {
        activeJob = null;
        report({
          job_id: job.job_id,
          status: "failed",
          error: "Gemini Agent 生成超时(180s)未检测到新视频",
          prompt: job.prompt,
          clip_name: job.clip_name,
        });
      }
    } finally {
      scanning = false;
    }
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin || !ev.data) return;
    const msg = ev.data;
    if (msg.type === "THIN_EXEC_JOB" && msg.job) {
      execJob(msg.job);
    } else if (msg.type === "THIN_SCAN_DOM") {
      scanDomForCompletion();
    } else if (msg.type === "THIN_PROBE_CREDITS") {
      window.postMessage(
        {
          type: "THIN_CREDITS_RESULT",
          requestId: msg.requestId || "",
          credits: null,
          email: "",
          creditsText: "Gemini Agent",
        },
        location.origin
      );
    } else if (msg.type === "THIN_SCHEDULE_PAGE_RELOAD") {
      const delay = Math.max(300, Number(msg.delayMs || 1500));
      setTimeout(() => {
        try { location.reload(); } catch (_e) {}
      }, delay);
    }
  });
})();
