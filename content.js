// Works on /file/d/<ID>/view pages AND on Drive list/search pages (preview overlay),
// where the ID is not in the URL and is read from the selected row's data-id.
const HTML_EXT_RE = /\.(html?|xhtml)\s*$/i;

function getAuthUser() {
  const m = /\/u\/(\d+)\//.exec(location.pathname) || /[?&]authuser=(\d+)/.exec(location.search);
  return m ? m[1] : "";
}

function rowName(row) {
  const raw = row.getAttribute("aria-label") ||
    (row.querySelector("[data-tooltip]") || {}).getAttribute?.("data-tooltip") ||
    row.textContent || "";
  return raw.split("\n")[0].trim();
}

// Preview opened from search results / a folder: the page URL does not change and the preview is a
// same-origin iframe (drive.google.com/viewer/main) with no file id in its markup. Its own request log
// does carry the id (.../file/d/<ID>/docos/..., .../drivesharing/clientmodel?id=<ID>), and its header
// has the file name. Both are read-only lookups in the page we already run on.
const VIEWER_ID_RE = /\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{25,})\/docos\/|\/drivesharing\/clientmodel\?(?:[^#]*&)?id=([A-Za-z0-9_-]{25,})/;

function findFromViewerFrame() {
  try {
    const frame = [...document.querySelectorAll("iframe")].find(
      (f) => /\/viewer\/main/.test(f.src) && f.getBoundingClientRect().width > 200
    );
    if (!frame) return null;
    // The request log keeps entries from every file previewed in this frame, so "latest entry" can be a
    // previous file. Collect all distinct ids (oldest to newest) and let the name / selection pick one.
    const ids = [];
    for (const e of frame.contentWindow.performance.getEntriesByType("resource")) {
      const m = VIEWER_ID_RE.exec(e.name);
      const id = m && (m[1] || m[2]);
      if (id) { const i = ids.indexOf(id); if (i >= 0) ids.splice(i, 1); ids.push(id); }
    }
    if (!ids.length) return null;
    const heading = frame.contentDocument.querySelector('[role="heading"][aria-level], span[aria-level]');
    const name = ((heading && heading.textContent) || "").trim();
    const rows = [...document.querySelectorAll("[data-id]")];
    const rowId = (r) => r.getAttribute("data-id");
    let id = null;
    // 1. a row whose name matches the preview header and whose id is one the preview requested
    if (name) {
      const hit = rows.find((r) => ids.includes(rowId(r)) && (r.textContent || "").includes(name));
      if (hit) id = rowId(hit);
    }
    // 2. the selected row, if the preview requested it
    if (!id) {
      const sel = document.querySelector('[data-id][aria-selected="true"]');
      if (sel && ids.includes(rowId(sel))) id = rowId(sel);
    }
    // 3. last resort: the most recent request
    if (!id) id = ids[ids.length - 1];
    return { id, name };
  } catch (_) {
    return null; // frame not ready or not accessible
  }
}

// Returns { id, name } for the file the user is looking at, or null.
function findFile() {
  const m = /\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)/.exec(location.pathname);
  if (m) return { id: m[1], name: document.title.replace(/\s*-\s*Google Drive\s*$/i, "").trim() };

  const viewer = findFromViewerFrame();
  if (viewer) return viewer;

  const row = document.querySelector('[data-id][aria-selected="true"]');
  if (row && row.getAttribute("data-id")) return { id: row.getAttribute("data-id"), name: rowName(row) };

  // Fallback: match the overlay title to a visible row by file name.
  const title = document.querySelector('[role="dialog"] [data-tooltip][aria-label$=".html"], [aria-label$=".html"][role="heading"]');
  const name = title && (title.getAttribute("aria-label") || title.textContent);
  if (name) {
    const hit = [...document.querySelectorAll("[data-id]")].find((el) => (el.textContent || "").includes(name.trim()));
    if (hit) return { id: hit.getAttribute("data-id"), name: name.trim() };
  }
  return null;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "get-id") {
    const f = findFile();
    sendResponse({ id: f ? f.id : null, authuser: getAuthUser() });
  }
});

// Show the button only while an .html/.htm/.xhtml file is open or selected.
function createButton() {
  const btn = document.createElement("button");
  btn.id = "dhv-btn";
  btn.textContent = "View as HTML";
  Object.assign(btn.style, {
    position: "fixed",
    bottom: "20px",
    right: "20px",
    zIndex: 2147483647,
    padding: "10px 16px",
    font: "500 14px Arial, sans-serif",
    color: "#fff",
    background: "#1a73e8",
    border: "none",
    borderRadius: "20px",
    boxShadow: "0 2px 6px rgba(0,0,0,.3)",
    cursor: "pointer",
  });
  btn.addEventListener("click", () => {
    const f = findFile();
    if (f && f.id) chrome.runtime.sendMessage({ type: "open-viewer", id: f.id, authuser: getAuthUser() });
  });
  return btn;
}

function syncButton() {
  const f = findFile();
  const show = !!(f && f.id && HTML_EXT_RE.test(f.name || ""));
  let btn = document.getElementById("dhv-btn");
  if (show && !btn && document.body) document.body.appendChild(createButton());
  else if (!show && btn) btn.remove();
}

let timer = null;
function scheduleSync() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; syncButton(); }, 250);
}

new MutationObserver(scheduleSync).observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["aria-selected"],
});
// The preview's requests finish after the DOM stops changing, so also re-check once a second.
setInterval(syncButton, 1000);
syncButton();
