const DEFAULT_HUB_BASE = "https://acosmi.com/publish-hub";
const ALLOWED_HUB_ORIGINS = new Set(["https://acosmi.com"]);
const POLL_ALARM_NAME = "crabpublish-edge-poll";

function validateHubBaseUrl(rawUrl) {
  const parsed = new URL(rawUrl || DEFAULT_HUB_BASE);
  if (!ALLOWED_HUB_ORIGINS.has(parsed.origin)) {
    throw new Error(`Disallowed Hub origin: ${parsed.origin}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`;
}

async function getConfig() {
  const data = await chrome.storage.local.get([
    "hubBaseUrl",
    "deviceId",
    "deviceToken",
    "deviceFingerprint",
  ]);
  return {
    hubBaseUrl: data.hubBaseUrl || DEFAULT_HUB_BASE,
    deviceId: data.deviceId || "",
    deviceToken: data.deviceToken || "",
    deviceFingerprint: data.deviceFingerprint || "",
  };
}

async function pairDevice(pairingCode, hubBaseUrl) {
  const normalizedHub = validateHubBaseUrl(hubBaseUrl);
  const fingerprint = `chrome-edge-${crypto.randomUUID().slice(0, 12)}`;
  const res = await fetch(`${normalizedHub}/edge/v1/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      pairingCode: String(pairingCode || "").trim(),
      deviceFingerprint: fingerprint,
      extensionVersion: chrome.runtime.getManifest().version,
      supportedPlatforms: ["toutiao"],
    }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload.deviceId || !payload.deviceToken) {
    throw new Error(payload.message || payload.error || `Pairing failed (${res.status})`);
  }
  await chrome.storage.local.set({
    hubBaseUrl: normalizedHub,
    deviceId: payload.deviceId,
    deviceToken: payload.deviceToken,
    deviceFingerprint: fingerprint,
  });
  await chrome.alarms.create(POLL_ALARM_NAME, { periodInMinutes: 0.5 });
  return { deviceId: payload.deviceId, hubBaseUrl: normalizedHub };
}

async function reportJob(cfg, jobId, report) {
  await fetch(`${validateHubBaseUrl(cfg.hubBaseUrl)}/edge/v1/jobs/${encodeURIComponent(jobId)}/report`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.deviceToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(report),
  });
}

async function executeToutiaoJob(cfg, job) {
  const payload = job.payload || {};
  const targetOrigin = payload.expectedOrigin || "https://mp.toutiao.com";
  if (targetOrigin !== "https://mp.toutiao.com") {
    await reportJob(cfg, job.id, {
      status: "failed",
      readbackMatched: false,
      reasonCode: "ORIGIN_NOT_ALLOWED",
      message: `Disallowed target origin: ${targetOrigin}`,
    });
    return;
  }

  const tabs = await chrome.tabs.query({ url: ["https://mp.toutiao.com/*"] });
  const tab = tabs[0];
  if (!tab || typeof tab.id !== "number") {
    await reportJob(cfg, job.id, {
      status: "action_required",
      readbackMatched: false,
      reasonCode: "TOUTIAO_TAB_NOT_OPEN",
      message: "Open https://mp.toutiao.com/profile_v4/graphic/publish in your signed-in browser first.",
    });
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "CRABPUBLISH_PREPARE_TOUTIAO",
      jobId: job.id,
      bindingHash: job.bindingHash,
      payload,
    });
    if (!response || typeof response !== "object") {
      throw new Error("No response from Toutiao content script");
    }
    await reportJob(cfg, job.id, {
      status: response.status || "failed",
      readbackMatched: Boolean(response.readbackMatched),
      reasonCode: response.reasonCode || "EDGE_RESULT",
      message: response.message || "",
      ...(response.remoteRef ? { remoteRef: response.remoteRef } : {}),
    });
  } catch (err) {
    await reportJob(cfg, job.id, {
      status: "failed",
      readbackMatched: false,
      reasonCode: "CONTENT_SCRIPT_ERROR",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function pollJobs() {
  const cfg = await getConfig();
  if (!cfg.deviceToken) return { polled: false, jobs: 0 };
  const res = await fetch(`${validateHubBaseUrl(cfg.hubBaseUrl)}/edge/v1/jobs/claim`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.deviceToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: "{}",
  });
  if (!res.ok) return { polled: true, jobs: 0, status: res.status };
  const data = await res.json().catch(() => ({ jobs: [] }));
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  for (const job of jobs) {
    await executeToutiaoJob(cfg, job);
  }
  return { polled: true, jobs: jobs.length };
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM_NAME) {
    void pollJobs();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "PAIR_DEVICE") {
    pairDevice(msg.pairingCode, msg.hubBaseUrl)
      .then((out) => sendResponse({ ok: true, ...out }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (msg.type === "POLL_NOW") {
    pollJobs()
      .then((out) => sendResponse({ ok: true, ...out }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  if (msg.type === "GET_STATUS") {
    getConfig()
      .then((cfg) =>
        sendResponse({
          ok: true,
          paired: Boolean(cfg.deviceId && cfg.deviceToken),
          deviceId: cfg.deviceId,
          hubBaseUrl: cfg.hubBaseUrl,
        }),
      )
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
  return false;
});
