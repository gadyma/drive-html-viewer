/**
 * Drive HTML Viewer - Apps Script web app.
 *
 *   ?id=<FILE_ID>                  render a Drive HTML file (relative assets inlined)
 *   ?folder=<FOLDER_ID>            list HTML files / subfolders in a folder
 *   ?folder=<FOLDER_ID>&path=a.html  render a file by path relative to a folder (used for page-to-page links)
 *   (no params)                    paste-a-link page
 *
 * Deploy: Execute as "User accessing the web app", access "Anyone within <your org>".
 */

var MAX_INLINE_BYTES = 3 * 1024 * 1024; // skip inlining bigger assets (Apps Script response limits)
var MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf'
};
var CACHE = {};
var START = Date.now();
var BUDGET_MS = 15000; // stop inlining assets after this long; show the page with what we have
var STATS = { assets: 0, skipped: 0 };
var RAW = false;

function overBudget_() {
  return Date.now() - START > BUDGET_MS;
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  START = Date.now();
  CACHE = {};
  STATS = { assets: 0, skipped: 0 };
  RAW = p.raw === '1'; // ?raw=1 -> show the file without inlining anything (diagnostic)
  try {
    if (p.id) return renderById_(p.id);
    if (p.folder && p.path) return renderByPath_(p.folder, p.path);
    return indexPage_(p.folder);
  } catch (err) {
    return page_('Error', '<p style="color:#b3261e">Could not open: ' + esc_(err.message) + '</p>' + backLink_());
  }
}

// ---------- rendering ----------

function renderById_(id) {
  var file = DriveApp.getFileById(id);
  var parents = file.getParents();
  var folder = parents.hasNext() ? parents.next() : null;
  return output_(file, folder);
}

function renderByPath_(folderId, path) {
  var hit = resolve_(DriveApp.getFolderById(folderId), path);
  if (!hit) throw new Error('File not found: ' + path);
  return output_(hit.file, hit.folder);
}

function output_(file, folder) {
  var html = file.getBlob().getDataAsString('UTF-8');
  var t0 = Date.now();
  if (folder && !RAW) html = process_(html, folder);
  Logger.log('viewer: %s bytes in, %s bytes out, %s inlined, %s lazy imgs, %s lazy refs, %s skipped, %sms%s',
    file.getSize(), html.length, STATS.assets, STATS.lazy || 0, STATS.dynamic || 0, STATS.skipped, Date.now() - t0, overBudget_() ? ' (BUDGET EXCEEDED)' : '');
  return HtmlService.createHtmlOutput(html)
    .setTitle(file.getName())
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function process_(html, folder) {
  var folderId = folder.getId();

  // <link rel=stylesheet href> -> <style>;  <link rel=icon href> -> data URI
  html = html.replace(/<link\b[^>]*>/gi, function (tag) {
    var href = attr_(tag, 'href');
    if (!href || !isRel_(href)) return tag;
    if (/\brel\s*=\s*["']?[^"'>]*stylesheet/i.test(tag)) {
      var hit = resolve_(folder, href);
      if (!hit) return tag;
      return '<style>' + inlineCssUrls_(hit.file.getBlob().getDataAsString('UTF-8'), hit.folder) + '</style>';
    }
    if (/\brel\s*=\s*["']?[^"'>]*icon/i.test(tag)) {
      var d = dataUri_(folder, href);
      return d ? setAttr_(tag, 'href', d) : tag;
    }
    return tag;
  });

  // <script src> -> inline
  html = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')([^>]*)>\s*<\/script>/gi,
    function (m, before, d, s, after) {
      var src = d !== undefined ? d : s;
      if (!isRel_(src)) return m;
      var hit = resolve_(folder, src);
      if (!hit) return m;
      var code = hit.file.getBlob().getDataAsString('UTF-8').replace(/<\/script/gi, '<\\/script');
      return '<script' + before + after + '>' + code + '</script>';
    });

  // bitmaps and media: <img src>, <source src>, <video poster>, <input type=image>
  var lazyCount = 0;
  html = html.replace(/<(img|source|video|input)\b[^>]*>/gi, function (tag, name) {
    ['src', 'poster'].forEach(function (a) {
      var v = attr_(tag, a);
      if (!v || !isRel_(v)) return;
      if (RASTER_RE.test(v) && a === 'src' && /^(img|source)$/i.test(name)) {
        // photos: do not embed, tag for lazy loading
        var w = walk_(folder, v);
        var id = w && listMap_(w.dir)[w.name];
        if (id) {
          tag = setAttr_(tag, 'src', PLACEHOLDER).replace(/^<(\w+)/, '<$1 data-dhv-src="' + signId_(id) + '"');
          lazyCount++;
          return;
        }
      }
      var d = dataUri_(folder, v);
      if (d) tag = setAttr_(tag, a, d);
    });
    return tag;
  });
  STATS.lazy = lazyCount;

  // Every other mention of a relative photo path (JSON gallery data, data-* attributes, escaped markup, JS strings)
  // becomes "dhv-img:<token>"; the loader resolves it when page JS assigns it to an <img>.
  var dynCount = 0;
  html = html.replace(/(["'(]|&quot;)((?:[^"'()\s&<>\\\/]+\/)*[^"'()\s&<>\\\/]+\.(?:jpe?g|png|gif|webp|bmp|avif))(?=["')?#]|&quot;)/gi,
    function (m, pre, path) {
      if (!isRel_(path)) return m;
      var w = walk_(folder, path);
      var id = w && listMap_(w.dir)[w.name];
      if (!id) return m;
      dynCount++;
      return pre + 'dhv-img:' + signId_(id);
    });
  STATS.dynamic = dynCount;

  if (lazyCount || dynCount) {
    var loader = loaderScript_();
    if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, function (m) { return m + loader; });
    else html = loader + html;
  }

  // url(...) inside <style> blocks and style="" attributes
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, function (m, a, css, c) {
    return a + inlineCssUrls_(css, folder) + c;
  });
  html = html.replace(/(\sstyle\s*=\s*")([^"]*url\([^"]*)(")/gi, function (m, a, css, c) {
    return a + inlineCssUrls_(css, folder) + c;
  });

  // links to sibling pages -> viewer URL; external links open in a new tab
  var base = ScriptApp.getService().getUrl();
  html = html.replace(/<a\b[^>]*>/gi, function (tag) {
    var href = attr_(tag, 'href');
    if (!href) return tag;
    if (isRel_(href) && /\.html?(?:[?#].*)?$/i.test(href)) {
      var path = href.split('#')[0].split('?')[0];
      var hash = href.indexOf('#') >= 0 ? href.substring(href.indexOf('#')) : '';
      tag = setAttr_(tag, 'href', base + '?folder=' + folderId + '&path=' + encodeURIComponent(decodeURI(path)) + hash);
      return /\btarget\s*=/i.test(tag) ? tag : tag.replace(/^<a/i, '<a target="_top"');
    }
    if (/^https?:\/\//i.test(href) && !/\btarget\s*=/i.test(tag)) return tag.replace(/^<a/i, '<a target="_blank" rel="noopener"');
    return tag;
  });

  return html;
}

// ---------- helpers ----------

function isRel_(u) {
  return !!u && !/^([a-z][a-z0-9+.-]*:|\/\/|#|data:)/i.test(String(u).trim());
}

function attr_(tag, name) {
  var m = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(tag);
  return m ? (m[1] !== undefined ? m[1] : m[2]) : null;
}

function setAttr_(tag, name, value) {
  var re = new RegExp('(\\s' + name + '\\s*=\\s*)(?:"[^"]*"|\'[^\']*\')', 'i');
  return tag.replace(re, function (m, pre) { return pre + '"' + value + '"'; });
}

// Walk a relative path's directories -> {dir, name} (name = last segment) or null.
function walk_(folder, rel) {
  var clean = rel.split('#')[0].split('?')[0];
  try { clean = decodeURI(clean); } catch (e) { /* keep as is */ }
  var parts = clean.split('/').filter(function (p) { return p && p !== '.'; });
  if (!parts.length) return null;
  var cur = folder;
  for (var i = 0; i < parts.length - 1; i++) {
    var key = 'dir|' + cur.getId() + '|' + parts[i];
    if (!(key in CACHE)) {
      var next = null;
      if (parts[i] === '..') {
        var up = cur.getParents();
        next = up.hasNext() ? up.next() : null;
      } else {
        var sub = cur.getFoldersByName(parts[i]);
        next = sub.hasNext() ? sub.next() : null;
      }
      CACHE[key] = next;
    }
    cur = CACHE[key];
    if (!cur) return null;
  }
  return { dir: cur, name: parts[parts.length - 1] };
}

// One listing per folder (name -> {id, mime}); far cheaper than a lookup + blob read per image.
function listMap_(dir) {
  var key = 'map|' + dir.getId();
  if (CACHE[key]) return CACHE[key];
  var map = {};
  var it = dir.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    map[f.getName()] = f.getId();
  }
  CACHE[key] = map;
  return map;
}

// Raster images are not embedded; they are loaded lazily by the page (see loaderScript_).
var RASTER_RE = /\.(jpe?g|png|gif|webp|bmp|avif)(?:[?#].*)?$/i;
var PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
var MAX_LAZY_BYTES = 8 * 1024 * 1024;

function secret_() {
  if (CACHE.secret) return CACHE.secret;
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('DHV_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); props.setProperty('DHV_SECRET', s); }
  CACHE.secret = s;
  return s;
}

// Signed token so page scripts can only request images this server handed out for this page.
function signId_(id) {
  var key = 'sig|' + id;
  if (CACHE[key]) return CACHE[key];
  var sig = Utilities.computeHmacSha256Signature(id, secret_());
  return (CACHE[key] = id + '.' + Utilities.base64EncodeWebSafe(sig).substring(0, 16));
}

// Called from the browser via google.script.run.
function dhvImage(token) {
  var i = String(token).lastIndexOf('.');
  var id = String(token).substring(0, i);
  if (!id || signId_(id) !== token) throw new Error('bad token');
  var file = DriveApp.getFileById(id);
  if (file.getSize() > MAX_LAZY_BYTES) return null;
  var blob = file.getBlob();
  var ext = file.getName().split('.').pop().toLowerCase();
  var type = MIME_BY_EXT[ext] || blob.getContentType();
  if (!/^image\//.test(type)) return null;
  return 'data:' + type + ';base64,' + Utilities.base64Encode(blob.getBytes());
}

// Runs in the browser (injected at the top of <head>, before the page's own scripts).
// - tags with data-dhv-src / data-dhv-poster are loaded when scrolled near, then the rest in the background;
// - any image whose src is set to "dhv-img:<token>" (by page JS, setAttribute, or innerHTML) is loaded on demand.
function dhvClient_() {
  var P = 'dhv-img:', PH = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  var cache = {}, waiting = {}, Q = [], active = 0, MAX = 4;
  var desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  var origSet = desc.set, origGet = desc.get;
  var sa = Element.prototype.setAttribute;

  function apply(el, a, u) {
    if (a === 'src' && el instanceof HTMLImageElement) origSet.call(el, u); else sa.call(el, a, u);
  }
  function done(tok, u) {
    active--;
    if (u) cache[tok] = u;
    var list = waiting[tok] || [];
    delete waiting[tok];
    if (u) list.forEach(function (w) { if (w.a !== 'src' || w.el.__dhvTok === tok) apply(w.el, w.a, u); });
    pump();
  }
  function pump() {
    while (active < MAX && Q.length) {
      active++;
      (function (tok) {
        google.script.run
          .withSuccessHandler(function (u) { done(tok, u); })
          .withFailureHandler(function () { done(tok, null); })
          .dhvImage(tok);
      })(Q.shift());
    }
  }
  function request(el, a, tok, back) {
    if (a === 'src') el.__dhvTok = tok;
    if (cache[tok]) { apply(el, a, cache[tok]); return; }
    if (!waiting[tok]) {
      waiting[tok] = [];
      if (back) Q.push(tok); else Q.unshift(tok);
    } else if (!back) {
      var i = Q.indexOf(tok);
      if (i > 0) { Q.splice(i, 1); Q.unshift(tok); }
    }
    waiting[tok].push({ el: el, a: a });
    pump();
  }

  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    configurable: true, enumerable: desc.enumerable, get: origGet,
    set: function (v) {
      if (typeof v === 'string' && v.indexOf(P) === 0) {
        origSet.call(this, PH);
        request(this, 'src', v.slice(P.length), false);
      } else { this.__dhvTok = null; origSet.call(this, v); }
    }
  });
  Element.prototype.setAttribute = function (n, v) {
    if (n === 'src' && this instanceof HTMLImageElement) {
      if (typeof v === 'string' && v.indexOf(P) === 0) {
        sa.call(this, 'src', PH);
        request(this, 'src', v.slice(P.length), false);
        return;
      }
      this.__dhvTok = null;
    }
    return sa.apply(this, arguments);
  };

  function scan(n) {
    if (n.nodeType !== 1) return;
    var imgs = n.tagName === 'IMG' ? [n] : [].slice.call(n.querySelectorAll ? n.querySelectorAll('img') : []);
    imgs.forEach(function (el) {
      var s = el.getAttribute('src');
      if (s && s.indexOf(P) === 0) { sa.call(el, 'src', PH); request(el, 'src', s.slice(P.length), false); }
    });
  }
  new MutationObserver(function (ms) {
    ms.forEach(function (m) { [].forEach.call(m.addedNodes, scan); });
  }).observe(document, { childList: true, subtree: true });

  function go(el, back) {
    var a = el.hasAttribute('data-dhv-src') ? 'src' : el.hasAttribute('data-dhv-poster') ? 'poster' : null;
    if (!a) return;
    var t = el.getAttribute('data-dhv-' + a);
    el.removeAttribute('data-dhv-' + a);
    request(el, a, t, back);
  }
  function init() {
    var els = [].slice.call(document.querySelectorAll('[data-dhv-src],[data-dhv-poster]'));
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { io.unobserve(e.target); go(e.target, false); } });
    }, { rootMargin: '800px' });
    els.forEach(function (el) { io.observe(el); });
    // hidden images (carousels, lightboxes) never intersect: load the rest in the background
    setTimeout(function () { els.forEach(function (el) { io.unobserve(el); go(el, true); }); }, 2500);
  }
  if (document.readyState !== 'loading') init(); else document.addEventListener('DOMContentLoaded', init);
}

function loaderScript_() {
  return '<script>(' + dhvClient_.toString() + ')();</script>';
}

// Resolve a relative path against a folder -> {file, folder} or null.
function resolve_(folder, rel) {
  if (overBudget_()) { STATS.skipped++; return null; }
  var w = walk_(folder, rel);
  if (!w) return null;
  var files = w.dir.getFilesByName(w.name);
  return files.hasNext() ? { file: files.next(), folder: w.dir } : null;
}

function dataUri_(folder, rel) {
  var key = folder.getId() + '|' + rel;
  if (key in CACHE) return CACHE[key];
  var out = null;
  try {
    var hit = resolve_(folder, rel);
    if (hit && hit.file.getSize() <= MAX_INLINE_BYTES) {
      var blob = hit.file.getBlob();
      var type = blob.getContentType();
      var ext = hit.file.getName().split('.').pop().toLowerCase();
      if (!type || type === 'application/octet-stream') type = MIME_BY_EXT[ext] || type;
      if (MIME_BY_EXT[ext]) type = MIME_BY_EXT[ext]; // Drive sometimes mislabels
      out = 'data:' + type + ';base64,' + Utilities.base64Encode(blob.getBytes());
      STATS.assets++;
    }
  } catch (e) { /* leave asset untouched */ }
  CACHE[key] = out;
  return out;
}

function inlineCssUrls_(css, folder) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, function (m, q, u) {
    if (!isRel_(u)) return m;
    var d = dataUri_(folder, u);
    return d ? "url('" + d + "')" : m;
  });
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// ---------- index / folder pages ----------

function backLink_() {
  return '<p><a href="' + esc_(ScriptApp.getService().getUrl()) + '" target="_top">Home</a></p>';
}

function page_(title, body) {
  var base = ScriptApp.getService().getUrl();
  var html = '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'body{font:16px/1.5 Arial,sans-serif;max-width:760px;margin:32px auto;padding:0 16px;color:#202124}' +
    'input{width:70%;padding:8px;font-size:15px}button{padding:8px 14px;font-size:15px}' +
    'li{margin:6px 0}</style></head><body>' +
    '<h2>' + esc_(title) + '</h2>' +
    '<p><input id="q" placeholder="Paste a Drive file or folder link"> <button onclick="go()">Open</button></p>' +
    body +
    '<script>var BASE=' + JSON.stringify(base) + ';' +
    'function go(){var v=document.getElementById("q").value.trim();' +
    'var fo=/\\/folders\\/([\\w-]+)/.exec(v);' +
    'var fi=/\\/file\\/d\\/([\\w-]+)/.exec(v)||/[?&]id=([\\w-]+)/.exec(v)||/^([\\w-]{20,})$/.exec(v);' +
    'var u=fo?BASE+"?folder="+fo[1]:fi?BASE+"?id="+fi[1]:null;' +
    'if(u)window.open(u,"_top");}' +
    'document.getElementById("q").addEventListener("keydown",function(e){if(e.key==="Enter")go();});' +
    '</script></body></html>';
  return HtmlService.createHtmlOutput(html).setTitle(title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function indexPage_(folderId) {
  if (!folderId) return page_('Drive HTML Viewer', '<p>Paste a link to an HTML file or a folder above.</p>');
  var base = ScriptApp.getService().getUrl();
  var folder = DriveApp.getFolderById(folderId);
  var items = [];
  var subs = folder.getFolders();
  while (subs.hasNext()) {
    var s = subs.next();
    items.push('<li>📁 <a target="_top" href="' + esc_(base + '?folder=' + s.getId()) + '">' + esc_(s.getName()) + '</a></li>');
  }
  var files = folder.getFiles();
  var htmlFiles = [];
  while (files.hasNext()) {
    var f = files.next();
    if (/\.html?$/i.test(f.getName())) htmlFiles.push(f);
  }
  htmlFiles.sort(function (a, b) { return a.getName().localeCompare(b.getName()); });
  htmlFiles.forEach(function (f) {
    items.push('<li>📄 <a target="_top" href="' + esc_(base + '?id=' + f.getId()) + '">' + esc_(f.getName()) + '</a></li>');
  });
  return page_(folder.getName(), items.length ? '<ul>' + items.join('') + '</ul>' : '<p>No HTML files or folders here.</p>');
}
