importScripts("config.js");

const FILE_RE = /\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/;
const QUERY_ID_RE = /[?&]id=([A-Za-z0-9_-]{10,})/;
const DRIVE_RE = /^https:\/\/drive\.google\.com\//;

const ICON_ON = { 16: "icons/icon16.png", 32: "icons/icon32.png" };
const ICON_OFF = { 16: "icons/grey16.png", 32: "icons/grey32.png" };

// Multi-account: Drive puts the account index in /u/N/ or ?authuser=N.
function extractAuthUser(url) {
  const m = /\/u\/(\d+)\//.exec(url || "") || /[?&]authuser=(\d+)/.exec(url || "");
  return m ? m[1] : "";
}

function extractId(url) {
  url = url || "";
  const f = FILE_RE.exec(url);
  if (f) return f[1];
  if (/\/folders\//.test(url)) return null; // a folder id is not a file id
  const q = QUERY_ID_RE.exec(url);
  return q ? q[1] : null;
}

// Accepts a full Apps Script URL or just the deployment id (AKfy...). Only script.google.com is allowed.
function normalizeUrl(v) {
  v = (v || "").trim();
  if (/^AKfy[\w-]+$/.test(v)) v = "https://script.google.com/macros/s/" + v + "/exec";
  return /^https:\/\/script\.google\.com\//.test(v) ? v : "";
}

// Priority: org policy (managed) > user setting (sync) > default in config.js.
async function getViewerUrl() {
  for (const area of ["managed", "sync"]) {
    try {
      const r = await chrome.storage[area].get("viewerUrl");
      const u = normalizeUrl(r.viewerUrl);
      if (u) return u;
    } catch (_) { /* area unavailable */ }
  }
  return normalizeUrl(VIEWER_URL);
}

async function openViewer(id, authuser = "") {
  const base = await getViewerUrl();
  const extra = authuser ? "&authuser=" + encodeURIComponent(authuser) : "";
  const url = base
    ? base + (base.includes("?") ? "&" : "?") + "id=" + encodeURIComponent(id) + extra
    : chrome.runtime.getURL("viewer.html?id=" + encodeURIComponent(id) + extra); // built-in fallback, HTML only
  chrome.tabs.create({ url });
}

// Coloured + enabled on Drive pages, grey + disabled everywhere else.
// (tab.url is only visible for hosts in host_permissions, so other sites read as undefined.)
function updateIcon(tab) {
  if (!tab || tab.id == null) return;
  const on = DRIVE_RE.test(tab.url || "");
  chrome.action.setIcon({ tabId: tab.id, path: on ? ICON_ON : ICON_OFF }).catch(() => {});
  (on ? chrome.action.enable(tab.id) : chrome.action.disable(tab.id)).catch(() => {});
}

function refreshAll() {
  chrome.tabs.query({}, (tabs) => tabs.forEach(updateIcon));
}

chrome.tabs.onUpdated.addListener((_id, _change, tab) => updateIcon(tab));
chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId, updateIcon));
chrome.runtime.onStartup.addListener(refreshAll);

chrome.action.onClicked.addListener((tab) => {
  const id = extractId(tab.url);
  if (id) return openViewer(id, extractAuthUser(tab.url));
  // Drive list/search preview: ask the content script to find the selected file.
  chrome.tabs.sendMessage(tab.id, { type: "get-id" }, (res) => {
    if (!chrome.runtime.lastError && res && res.id) openViewer(res.id, res.authuser || extractAuthUser(tab.url));
  });
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("help.html") });
  chrome.contextMenus.create({
    id: "view-html",
    title: "View as HTML",
    contexts: ["link"],
    targetUrlPatterns: ["https://drive.google.com/file/d/*", "https://drive.google.com/open?id=*"],
  });
  refreshAll();
});

chrome.contextMenus.onClicked.addListener((info) => {
  const id = extractId(info.linkUrl);
  if (id) openViewer(id, extractAuthUser(info.linkUrl) || extractAuthUser(info.pageUrl));
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "open-viewer" && msg.id) openViewer(msg.id, msg.authuser || "");
});
