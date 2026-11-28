// Fallback viewer, used when no Apps Script URL is configured (config.js).
// Fetches only the HTML file using your own Drive session; relative assets are not resolved.
const id = new URLSearchParams(location.search).get("id");
const msg = document.getElementById("msg");
const frame = document.getElementById("frame");

function decode(buf) {
  let text = new TextDecoder("utf-8").decode(buf);
  // Honour a declared non-UTF-8 charset (e.g. windows-1255 for Hebrew pages).
  const m = /<meta[^>]+charset=["']?\s*([\w-]+)/i.exec(text.slice(0, 2048));
  if (m && !/^utf-?8$/i.test(m[1])) {
    try { text = new TextDecoder(m[1]).decode(buf); } catch (_) { /* keep utf-8 */ }
  }
  return text;
}

async function load() {
  if (!id) throw new Error("No file id.");
  const url = "https://drive.usercontent.google.com/download?export=download&confirm=t&id=" + encodeURIComponent(id);
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error("Drive returned HTTP " + res.status + ". Are you signed in with access to this file?");
  const html = decode(await res.arrayBuffer());
  if (/accounts\.google\.com/i.test(html.slice(0, 4000)) && /<title>\s*(Sign in|Google Accounts)/i.test(html)) {
    throw new Error("Got a Google sign-in page. Sign in to Drive in this browser profile and retry.");
  }
  return html;
}

load().then((html) => {
  frame.addEventListener("load", () => frame.contentWindow.postMessage(html, "*"), { once: true });
  frame.style.display = "block";
  msg.remove();
  setTimeout(() => frame.contentWindow.postMessage(html, "*"), 300);
}).catch((err) => {
  msg.textContent = "Could not load file: " + err.message;
});
