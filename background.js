const API_BASE = "http://127.0.0.1:8788";
const MAX_REF_IMAGE_BYTES = 25 * 1024 * 1024;
const ALLOWED_REPORT_KEYS = [
  "job_id", "worker_id", "status", "error", "video_url", "video_b64", "tile_uuid",
  "credits", "credits_text", "quota_exhausted", "deleted_count",
  "clear_token", "uploaded_count", "failed_count", "prompt", "clip_name",
];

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

function detectImageMime(bytes) {
  if (!bytes || bytes.length < 12) return "";
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return "image/gif";
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  // AVIF / HEIF: ....ftypavif / ftypheic / ftypmif1
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heif";
  }
  return "";
}

// 系统级防睡眠：防止多浏览器跑任务期间系统休眠（仅保持系统唤醒，不强制亮屏）
function ensureKeepAwake() {
  try {
    if (chrome.power && typeof chrome.power.requestKeepAwake === "function") {
      chrome.power.requestKeepAwake("system");
    }
  } catch (_e) {}
}

ensureKeepAwake();

try {
  if (chrome.alarms) {
    chrome.alarms.create("THIN_BG_KEEPALIVE", { periodInMinutes: 1 });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === "THIN_BG_KEEPALIVE") {
        ensureKeepAwake();
      }
    });
  }
} catch (_e) {}

chrome.runtime.onStartup?.addListener(ensureKeepAwake);
chrome.runtime.onInstalled?.addListener(ensureKeepAwake);

function isAllowedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) {
    if (sender.frameId !== 0) return false;
    try {
      const u = new URL(sender.url || sender.tab.url || "");
      if (u.protocol !== "https:") return false;
      const host = u.hostname.toLowerCase();
      if (host === "flow.google.com" || host === "labs.google" || host.endsWith(".labs.google")) {
        return true;
      }
      if (host === "docs.google.com" && u.pathname.startsWith("/videos/")) {
        return true;
      }
      if (host === "gemini.google.com" && u.pathname.startsWith("/agent")) {
        return true;
      }
      return false;
    } catch (_e) {
      return false;
    }
  }
  return true;
}

// 长连接保活：接收 content.js 心跳，防止 MV3 Service Worker 休眠
chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== "thin-keepalive") return;
  if (!isAllowedSender(port.sender)) return;
  port.onMessage.addListener(() => {
    ensureKeepAwake();
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!isAllowedSender(sender)) return;
  if (!msg || !msg.type) return;

  if (msg.type === "THIN_CLOSE_TAB") {
    try {
      const tabId = sender && sender.tab ? sender.tab.id : null;
      const winId = sender && sender.tab ? sender.tab.windowId : null;
      sendResponse({ ok: true });
      setTimeout(() => {
        if (msg.closeWindow && winId != null) {
          chrome.windows.remove(winId, () => {
            if (chrome.runtime.lastError && tabId != null) {
              chrome.tabs.remove(tabId, () => void chrome.runtime.lastError);
            }
          });
        } else if (tabId != null) {
          chrome.tabs.remove(tabId, () => void chrome.runtime.lastError);
        }
      }, 150);
    } catch (_e) {
      sendResponse({ ok: false });
    }
    return;
  }

  if (msg.type === "THIN_PING") {
    ensureKeepAwake();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === "THIN_RELOAD_SELF") {
    try {
      sendResponse({ ok: true });
      setTimeout(() => {
        try { chrome.runtime.reload(); } catch (_re) {}
      }, 250);
    } catch (_e) {
      sendResponse({ ok: false });
    }
    return;
  }

  if (msg.type === "THIN_NEXT_JOB") {
    const params = new URLSearchParams({
      worker_id: msg.workerId || "",
      account: msg.account || "",
      ext_version: (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "",
    });
    if (msg.credits !== null && msg.credits !== undefined && msg.credits !== "") {
      params.set("credits", String(msg.credits));
    }
    if (msg.creditsText) {
      params.set("credits_text", String(msg.creditsText));
    }
    if (msg.quotaExhausted) {
      params.set("quota_exhausted", "1");
    }
    const url = `${API_BASE}/api/thin/next-job?${params.toString()}`;
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(async (data) => {
        if (data && data.has_job && data.job && data.job.ref_image_path) {
          try {
            const imgResp = await fetch(`${API_BASE}/api/media?path=${encodeURIComponent(data.job.ref_image_path)}`);
            if (imgResp.ok) {
              const rawCt = (imgResp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
              if (rawCt && !rawCt.startsWith("image/") && rawCt !== "application/octet-stream") {
                throw new Error(`ref_image unexpected content-type: ${rawCt}`);
              }
              const contentLen = Number(imgResp.headers.get("content-length") || 0);
              if (contentLen > 0 && contentLen > MAX_REF_IMAGE_BYTES) {
                throw new Error(`ref_image too large: ${contentLen}`);
              }
              const buf = await imgResp.arrayBuffer();
              if (buf.byteLength > MAX_REF_IMAGE_BYTES) {
                throw new Error(`ref_image too large: ${buf.byteLength}`);
              }
              const bytes = new Uint8Array(buf);
              const detectedMime = detectImageMime(bytes);
              if (!detectedMime) {
                throw new Error("ref_image invalid image magic bytes");
              }
              let bin = "";
              for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
              }
              data.job.ref_image_b64 = btoa(bin);
              data.job.ref_image_mime = detectedMime;
            }
          } catch (e) {}
        }
        sendResponse({ ok: true, data });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === "THIN_GET_SUBMITTED") {
    fetch(`${API_BASE}/api/thin/status`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((st) => {
        const workerAcc = {};
        for (const w of (st.workers || [])) {
          if (w && w.worker_id) workerAcc[w.worker_id] = String(w.account || "").toLowerCase();
        }
        const submitted = (st.items || [])
          .filter((it) => it && it.status === "submitted" && it.job_id && it.prompt)
          .map((it) => ({
            job_id: it.job_id,
            clip_name: it.clip_name || "",
            prompt: it.prompt || "",
            worker_id: it.worker_id || "",
            account: workerAcc[it.worker_id] || "",
          }));
        sendResponse({ ok: true, items: submitted });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err), items: [] }));
    return true;
  }

  if (msg.type === "THIN_REPORT") {
    const rawPayload = msg.payload && typeof msg.payload === "object" ? msg.payload : {};
    const safePayload = {};
    for (const k of ALLOWED_REPORT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(rawPayload, k)) safePayload[k] = rawPayload[k];
    }
    if (safePayload.video_url !== undefined && safePayload.video_url !== "" && !isAllowedGoogleMediaUrl(safePayload.video_url)) {
      delete safePayload.video_url;
      if (safePayload.status === "completed" && !safePayload.video_b64) {
        sendResponse({ ok: false, error: "blocked invalid video_url" });
        return true;
      }
    }
    fetch(`${API_BASE}/api/thin/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(safePayload),
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});
