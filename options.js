const input = document.getElementById("viewerUrl");
const save = document.getElementById("save");
const status = document.getElementById("status");

function normalizeUrl(v) {
  v = (v || "").trim();
  if (/^AKfy[\w-]+$/.test(v)) v = "https://script.google.com/macros/s/" + v + "/exec";
  return /^https:\/\/script\.google\.com\//.test(v) ? v : "";
}

async function init() {
  const managed = await chrome.storage.managed.get("viewerUrl").catch(() => ({}));
  if (managed.viewerUrl) {
    input.value = managed.viewerUrl;
    input.disabled = save.disabled = true;
    status.textContent = "This setting is managed by your organization.";
    return;
  }
  const sync = await chrome.storage.sync.get("viewerUrl").catch(() => ({}));
  input.value = sync.viewerUrl || "";
}

save.addEventListener("click", async () => {
  const raw = input.value.trim();
  const url = normalizeUrl(raw);
  if (raw && !url) {
    status.textContent = "Enter a script.google.com URL or a deployment id (AKfy…).";
    return;
  }
  await chrome.storage.sync.set({ viewerUrl: url });
  input.value = url;
  status.textContent = url ? "Saved." : "Cleared (using the default).";
});

init();
