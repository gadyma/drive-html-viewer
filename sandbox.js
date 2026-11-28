// Manifest sandbox page: relaxed CSP, unique origin. Renders the HTML it is sent.
let rendered = false;
window.addEventListener("message", (e) => {
  if (rendered || typeof e.data !== "string") return;
  rendered = true;
  document.open();
  document.write(e.data);
  document.close();
});
