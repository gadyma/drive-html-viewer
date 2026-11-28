// Works on /file/d/<ID>/view pages AND on Drive list/search pages (preview overlay),
// where the ID is not in the URL and is read from the selected row's data-id.
function findFileId() {
  const m = /\/file\/d\/([A-Za-z0-9_-]+)/.exec(location.pathname);
  if (m) return m[1];

  const row = document.querySelector('[data-id][aria-selected="true"]');
  if (row && row.getAttribute("data-id")) return row.getAttribute("data-id");

  // Fallback: match the overlay title to a visible row by file name.
  const title = document.querySelector('[role="dialog"] [data-tooltip][aria-label$=".html"], [aria-label$=".html"][role="heading"]');
  const name = title && (title.getAttribute("aria-label") || title.textContent);
  if (name) {
    const hit = [...document.querySelectorAll("[data-id]")].find((el) => (el.textContent || "").includes(name.trim()));
    if (hit) return hit.getAttribute("data-id");
  }
  return null;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "get-id") sendResponse({ id: findFileId() });
});

if (!document.getElementById("dhv-btn")) {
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
    const id = findFileId();
    if (id) {
      chrome.runtime.sendMessage({ type: "open-viewer", id });
    } else {
      btn.textContent = "Select an HTML file first";
      setTimeout(() => (btn.textContent = "View as HTML"), 2000);
    }
  });
  document.body.appendChild(btn);
}
