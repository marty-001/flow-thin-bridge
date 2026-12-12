const API_BASE = "http://127.0.0.1:8788";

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

// 长连接保活：接收 content.js 心跳，防止 MV3 Service Worker 休眠
chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== "thin-keepalive") return;
  if (port.sender && port.sender.id !== chrome.runtime.id) return;
  port.onMessage.addListener(() => {
    ensureKeepAwake();
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return;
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
      .then((r) => r.json())
      .then(async (data) => {
        if (data && data.has_job && data.job && data.job.ref_image_path) {
          try {
            const imgResp = await fetch(`${API_BASE}/api/media?path=${encodeURIComponent(data.job.ref_image_path)}`);
            if (imgResp.ok) {
              const buf = await imgResp.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let bin = "";
              for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
              }
              data.job.ref_image_b64 = btoa(bin);
              data.job.ref_image_mime = imgResp.headers.get("content-type") || "image/jpeg";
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
      .then((r) => r.json())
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
    fetch(`${API_BASE}/api/thin/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.payload || {}),
    })
      .then((r) => r.json())
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});
