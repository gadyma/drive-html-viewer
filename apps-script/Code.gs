/**
 * Drive HTML Viewer - Apps Script web app.
 *
 *   ?id=<FILE_ID>                  render a Drive HTML file (relative assets inlined)
 *   ?folder=<FOLDER_ID>            list HTML files / subfolders in a folder
 *   ?folder=<FOLDER_ID>&path=a.html  render a file by path relative to a folder (used for page-to-page links)
 *   (no params)                    paste-a-link page
 *   &comments=0                    hide the Drive-comments panel (shown by default on rendered files)
 *
 * Deploy: Execute as "User accessing the web app", access "Anyone within <your org>".
 */

var MAX_INLINE_BYTES = 3 * 1024 * 1024; // skip inlining bigger assets (Apps Script response limits)
var MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf'
};
var MEDIA_MIME = {
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', oga: 'audio/ogg'
};
var CACHE = {};
var START = Date.now();
var BUDGET_MS = 15000; // stop inlining assets after this long; show the page with what we have
var STATS = { assets: 0, skipped: 0 };
var RAW = false;
var COMMENTS = false;
var PARAMS = {};
var ROOT_ID = '';

function overBudget_() {
  return Date.now() - START > BUDGET_MS;
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  START = Date.now();
  CACHE = {};
  STATS = { assets: 0, skipped: 0 };
  PARAMS = p;
  ROOT_ID = '';
  RAW = p.raw === '1'; // ?raw=1 -> show the file without inlining anything (diagnostic)
  try {
    COMMENTS = p.comments !== '0'; // comments panel is on by default; ?comments=0 hides it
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
  ROOT_ID = folderId; // relative paths may never climb above this folder
  var hit = resolve_(DriveApp.getFolderById(folderId), path);
  if (!hit) throw new Error('File not found: ' + path);
  return output_(hit.file, hit.folder);
}

function output_(file, folder) {
  if (!isTrusted_(file) && !hasTrustToken_(file)) return untrustedPage_(file);
  if (folder && !ROOT_ID) ROOT_ID = folder.getId(); // opened by id: confine to the file's own folder
  var html = file.getBlob().getDataAsString('UTF-8');
  var t0 = Date.now();
  if (folder && !RAW) html = process_(html, folder);
  if (COMMENTS) html = addCommentsUi_(html, file.getId());
  if (PARAMS.debug === '1') html = addDebug_(html);
  html = addCsp_(html);
  Logger.log('viewer: %s bytes in, %s bytes out, %s inlined, %s lazy imgs, %s lazy refs, %s skipped, %sms%s',
    file.getSize(), html.length, STATS.assets, STATS.lazy || 0, STATS.dynamic || 0, STATS.skipped, Date.now() - t0, overBudget_() ? ' (BUDGET EXCEEDED)' : '');
  return HtmlService.createHtmlOutput(html)
    .setTitle((PARAMS.debug === '1' ? '[debug ' + Math.round(html.length / 1024) + 'KB] ' : '') + file.getName())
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
      if (!hit || !/\.css$/i.test(hit.file.getName())) return tag;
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
      if (!hit || !/\.m?js$/i.test(hit.file.getName())) return m;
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

  // Videos are too big to inline: every relative video path becomes "dhv-vid:<token>"; the page gets a Play button that
  // streams the file in chunks (dhvVideo) and plays it from a blob.
  var vidCount = 0;
  html = html.replace(/(["'(]|&quot;)((?:[^"'()\s&<>\\\/]+\/)*[^"'()\s&<>\\\/]+\.(?:mp4|webm|ogv|mov|m4v))(?=["')?#]|&quot;)/gi,
    function (m, pre, path) {
      if (!isRel_(path)) return m;
      var w = walk_(folder, path);
      var id = w && listMap_(w.dir)[w.name];
      if (!id) return m;
      vidCount++;
      return pre + 'dhv-vid:' + signId_(id);
    });
  STATS.videos = vidCount;

  if (lazyCount || dynCount || vidCount) {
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

// ?debug=1: shows script errors, failed loads and basic page stats in a banner on the rendered page.
function addDebug_(html) {
  // what the server is sending, so the banner can show whether the frame changed it
  var expect = [], re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi, mm;
  while ((mm = re.exec(html))) {
    if (/\bsrc\s*=/i.test(mm[1])) continue;
    var ln = mm[2].split('\n');
    expect.push({ len: mm[2].length, lines: ln.length, l244: (ln[243] || '').substring(40, 180) });
  }
  var expectJs = JSON.stringify(expect).replace(/</g, '\\u003c');
  var js = 'var DHVX=' + expectJs + ';(function(){var b=document.createElement("pre");b.style.cssText="position:fixed;left:0;right:0;top:0;max-height:45vh;overflow:auto;z-index:2147483647;margin:0;padding:8px;background:#fff3cd;color:#000;font:12px monospace;white-space:pre-wrap;direction:ltr;text-align:left";' +
    'function add(t){b.textContent+=t+"\\n";if(!b.parentNode&&document.documentElement)document.documentElement.appendChild(b)}' +
    'add("DHV debug: page script started");' +
    'window.addEventListener("error",function(e){add("ERROR: "+(e.message||(e.target&&(e.target.src||e.target.href))||"resource")+(e.lineno?" @"+e.lineno+":"+e.colno:""))},true);' +
    'window.addEventListener("unhandledrejection",function(e){add("REJECTION: "+(e.reason&&(e.reason.stack||e.reason.message)||e.reason))});' +
    'document.addEventListener("DOMContentLoaded",function(){add("DOMContentLoaded; body elements: "+document.body.getElementsByTagName("*").length);' +
    'var k=0;Array.prototype.forEach.call(document.scripts,function(s,i){if(s.src||!s.text)return;var t=s.text,bad="";try{new Function(t)}catch(e){bad=e.message}' +
    'var ls=t.split("\\n");add("script#"+i+" len="+t.length+" lines="+ls.length+(bad?" SYNTAX ERROR: "+bad:" parses ok"));' +
    'var x=DHVX[k++-1];if(x)add("  server sent: len="+x.len+" lines="+x.lines+(x.len===t.length?" (same)":" (DIFFERENT)"));' +
    'if(bad){add("  L244 cols 40-180 got:      "+(ls[243]||"").slice(40,180));if(x)add("  L244 cols 40-180 expected: "+x.l244);add("  L243: "+(ls[242]||"").slice(0,140));add("  L245: "+(ls[244]||"").slice(0,140))}})});' +
    'setTimeout(function(){add("after 3s: body elements "+document.body.getElementsByTagName("*").length+", text length "+document.body.innerText.length+", viewport "+innerWidth+"x"+innerHeight)},3000);' +
    '})();';
  var tag = '<script>' + js + '</script>';
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, function (m) { return m + tag; });
  return tag + html;
}

// ---------- security ----------

// Content-Security-Policy injected at the top of every rendered file: page scripts cannot send data out
// with fetch/XHR/WebSocket or by submitting forms. Script property DHV_CSP overrides the policy ("off" disables it).
var DEFAULT_CSP = "connect-src 'none'; form-action 'none'";

function addCsp_(html) {
  var csp = PropertiesService.getScriptProperties().getProperty('DHV_CSP') || DEFAULT_CSP;
  if (csp === 'off') return html;
  var meta = '<meta http-equiv="Content-Security-Policy" content="' + esc_(csp) + '">';
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, function (m) { return m + meta; });
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, function (m) { return m + '<head>' + meta + '</head>'; });
  var dt = /^\s*<!doctype[^>]*>/i.exec(html);
  return dt ? dt[0] + '<head>' + meta + '</head>' + html.substring(dt[0].length) : '<head>' + meta + '</head>' + html;
}

// Session.getActiveUser() needs the userinfo.email scope, which this project does not request, so it comes back
// empty. The owner of the viewer's own My Drive root is the viewer, and needs only the Drive scope.
function viewerEmail_() {
  if (CACHE.me !== undefined) return CACHE.me;
  var me = '';
  try { me = String(Session.getActiveUser().getEmail() || ''); } catch (e) { me = ''; }
  if (!me) { try { me = String(DriveApp.getRootFolder().getOwner().getEmail() || ''); } catch (e) { me = ''; } }
  return (CACHE.me = me.toLowerCase());
}

function domainOf_(email) {
  var m = /@([^@]+)$/.exec(email || '');
  return m ? m[1] : '';
}

// A file is trusted when the viewer owns it, it has no personal owner (shared drive), or its owner is in
// the viewer's own Workspace domain. Anything else asks the viewer before its scripts run.
function isTrusted_(file) {
  var owner = '';
  try { var o = file.getOwner(); owner = o ? String(o.getEmail() || '').toLowerCase() : ''; } catch (e) { owner = ''; }
  if (!owner) return true;
  var me = viewerEmail_();
  if (!me) return false;
  if (owner === me) return true;
  var d = domainOf_(me);
  return !!d && d !== 'gmail.com' && d !== 'googlemail.com' && d === domainOf_(owner);
}

// Signed with the server secret and bound to this file and this viewer, so a crafted link cannot skip the prompt.
function trustToken_(file) {
  var who = viewerEmail_();
  if (!who) { try { who = Session.getTemporaryActiveUserKey(); } catch (e) { who = ''; } }
  var sig = Utilities.computeHmacSha256Signature('trust|' + file.getId() + '|' + who, secret_());
  return Utilities.base64EncodeWebSafe(sig).substring(0, 22);
}

function hasTrustToken_(file) {
  return !!PARAMS.ok && PARAMS.ok === trustToken_(file);
}

function untrustedPage_(file) {
  var owner = '';
  try { var o = file.getOwner(); owner = o ? (o.getName() ? o.getName() + ' <' + o.getEmail() + '>' : o.getEmail()) : ''; } catch (e) {}
  var qs = [];
  for (var k in PARAMS) if (k !== 'ok') qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(PARAMS[k]));
  qs.push('ok=' + encodeURIComponent(trustToken_(file)));
  var run = ScriptApp.getService().getUrl() + '?' + qs.join('&');
  return page_('Run this page?',
    '<div style="border:1px solid #f0c36d;background:#fff8e1;padding:14px 16px;border-radius:8px">' +
    '<p><b>' + esc_(file.getName()) + '</b> is owned by <b>' + esc_(owner || 'someone outside your organization') + '</b>.</p>' +
    '<p>HTML pages can run scripts, show fake sign-in forms and act with your Google account. ' +
    'Only continue if you trust the owner.</p>' +
    '<p><a href="' + esc_(run) + '" target="_top"><button>Run the page</button></a> ' + backLink_().replace(/^<p>|<\/p>$/g, '') + '</p></div>');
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
        // Only back to the folder we came down from; never above the root (no climbing out of the opened tree).
        next = CACHE['par|' + cur.getId()] || null;
      } else {
        var sub = cur.getFoldersByName(parts[i]);
        next = sub.hasNext() ? sub.next() : null;
        if (next && next.getId() !== ROOT_ID && !CACHE['par|' + next.getId()]) CACHE['par|' + next.getId()] = cur;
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

var MAX_VIDEO_BYTES = 200 * 1024 * 1024;
var VIDEO_CHUNK = 3 * 1024 * 1024;

// Called from the browser via google.script.run: one chunk (base64) of a video the page was handed a token for.
function dhvVideo(token, idx) {
  var i = String(token).lastIndexOf('.');
  var id = String(token).substring(0, i);
  if (!id || signId_(id) !== token) throw new Error('bad token');
  var file = DriveApp.getFileById(id);
  var ext = file.getName().split('.').pop().toLowerCase();
  if (!/^(mp4|webm|ogv|mov|m4v)$/.test(ext) || file.getSize() > MAX_VIDEO_BYTES) return null;
  var bytes = file.getBlob().getBytes();
  var n = Math.ceil(bytes.length / VIDEO_CHUNK);
  idx = Number(idx);
  if (!(idx >= 0 && idx < n)) return null;
  return {
    n: n,
    mime: MEDIA_MIME[ext] || 'video/mp4',
    data: Utilities.base64Encode(bytes.slice(idx * VIDEO_CHUNK, (idx + 1) * VIDEO_CHUNK))
  };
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

// Browser side of video support: any <video> whose src is "dhv-vid:<token>" (innerHTML, setAttribute or .src) gets a
// Play overlay; clicking it (or opening the enlarged view) downloads the chunks and plays the blob.
function dhvVideoClient_() {
  var P = 'dhv-vid:', vc = {}, wait = {};
  var sa = Element.prototype.setAttribute, ra = Element.prototype.removeAttribute;
  var d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src'), oset = d.set;

  function b2u(b64) {
    var s = atob(b64), u = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u;
  }
  function load(tok, prog, cb) {
    if (vc[tok]) { cb(vc[tok]); return; }
    if (wait[tok]) { wait[tok].push({ p: prog, cb: cb }); return; }
    wait[tok] = [{ p: prog, cb: cb }];
    var parts = [], n = 0, got = 0, mime = 'video/mp4', failed = false;
    function each(f) { (wait[tok] || []).slice().forEach(f); }
    function fail() { if (failed) return; failed = true; var l = wait[tok] || []; delete wait[tok]; l.forEach(function (w) { w.cb(null); }); }
    function fin() {
      var u = URL.createObjectURL(new Blob(parts, { type: mime }));
      vc[tok] = u;
      var l = wait[tok] || []; delete wait[tok];
      l.forEach(function (w) { w.cb(u); });
    }
    function get(i, then) {
      google.script.run
        .withSuccessHandler(function (r) {
          if (failed) return;
          if (!r) { fail(); return; }
          try { parts[i] = b2u(r.data); } catch (e) { fail(); return; }
          n = r.n; mime = r.mime || mime; got++;
          each(function (w) { if (w.p) w.p(got, n); });
          then();
        })
        .withFailureHandler(fail)
        .dhvVideo(tok, i);
    }
    get(0, function () {
      if (n === 1) { fin(); return; }
      var next = 1, active = 0;
      (function pump() {
        while (!failed && active < 2 && next < n) {
          active++;
          get(next++, function () { active--; if (got === n) fin(); else pump(); });
        }
      })();
    });
  }

  function ui(el, tok) {
    if (!el.isConnected || el.__dhvOv) return;
    var host = el.offsetParent || el.parentNode;
    if (!host) return;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    var ov = document.createElement('div');
    ov.style.cssText = 'position:absolute;z-index:1;display:flex;align-items:center;justify-content:center;background:rgba(13,10,46,.45);color:#fff;font:600 15px Arial,sans-serif;cursor:pointer;text-align:center;direction:ltr';
    function place() {
      ov.style.left = el.offsetLeft + 'px'; ov.style.top = el.offsetTop + 'px';
      ov.style.width = el.offsetWidth + 'px'; ov.style.height = el.offsetHeight + 'px';
    }
    place();
    if (window.ResizeObserver) new ResizeObserver(place).observe(el);
    ov.textContent = '\u25B6 Play video';
    host.appendChild(ov);
    el.__dhvOv = ov;
    function start(ev) {
      if (ev) { ev.preventDefault(); ev.stopPropagation(); }
      if (ov.__busy) return;
      ov.__busy = true; ov.style.cursor = 'default'; ov.textContent = 'Loading video\u2026 0%';
      load(tok, function (g, n) { ov.textContent = 'Loading video\u2026 ' + Math.round(100 * g / Math.max(n, 1)) + '%'; }, function (u) {
        if (!u) { ov.__busy = false; ov.style.cursor = 'pointer'; ov.textContent = 'Could not load the video. Click to retry'; return; }
        if (el.__dhvOv === ov) el.__dhvOv = null;
        if (ov.parentNode) ov.parentNode.removeChild(ov);
        if (el.__dhvTok === tok) { oset.call(el, u); if (el.play) { var pr = el.play(); if (pr && pr.catch) pr.catch(function () {}); } }
      });
    }
    ov.addEventListener('click', start);
    if (el.autoplay) start();
  }
  function attach(el, tok) {
    el.__dhvTok = tok;
    if (vc[tok]) { oset.call(el, vc[tok]); return; }
    ra.call(el, 'src');
    setTimeout(function () { if (el.__dhvTok === tok) ui(el, tok); }, 0);
  }

  Object.defineProperty(HTMLMediaElement.prototype, 'src', {
    configurable: true, enumerable: d.enumerable, get: d.get,
    set: function (v) {
      if (typeof v === 'string' && v.indexOf(P) === 0) attach(this, v.slice(P.length).split('#')[0]);
      else { this.__dhvTok = null; oset.call(this, v); }
    }
  });
  Element.prototype.setAttribute = function (n, v) {
    if (n === 'src' && this instanceof HTMLMediaElement && typeof v === 'string' && v.indexOf(P) === 0) {
      attach(this, v.slice(P.length).split('#')[0]);
      return;
    }
    return sa.apply(this, arguments);
  };

  function scan(n) {
    if (n.nodeType !== 1) return;
    var vs = n.tagName === 'VIDEO' ? [n] : [].slice.call(n.querySelectorAll ? n.querySelectorAll('video') : []);
    vs.forEach(function (el) {
      var s = el.getAttribute('src');
      if (s && s.indexOf(P) === 0) attach(el, s.slice(P.length).split('#')[0]);
    });
  }
  new MutationObserver(function (ms) {
    ms.forEach(function (m) { [].forEach.call(m.addedNodes, scan); });
  }).observe(document, { childList: true, subtree: true });
}

function loaderScript_() {
  return '<script>(' + dhvClient_.toString() + ')();(' + dhvVideoClient_.toString() + ')();</script>';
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
      if (!MIME_BY_EXT[ext] && !MEDIA_MIME[ext]) throw new Error('type not allowed'); // images, fonts, media only
      if (!type || type === 'application/octet-stream') type = MIME_BY_EXT[ext] || MEDIA_MIME[ext] || type;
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


// ---------- comments (experimental: stored as native Drive comments on the file) ----------
// Needs the Advanced Drive service (v3) and the "drive" scope (see appsscript.json).
// A comment's text is stored as written; the selected passage is appended as a marker "[dhv:<json>]"
// so the viewer can find it again. Drive shows the marker in its own comment panel.

var MARK_RE = /\n*\[dhv:(\{[\s\S]*\})\]\s*$/;

function addCommentsUi_(html, fileId) {
  var tag = '<script>window.DHV_TOKEN=' + JSON.stringify(signId_(fileId)).replace(/</g, '\\u003c') + ';(' +
    dhvCommentsClient_.toString() + ')();</script>';
  return /<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, function () { return tag + '</body>'; }) : html + tag;
}

function fileFromToken_(token) {
  var i = String(token).lastIndexOf('.');
  var id = String(token).substring(0, i);
  if (!id || signId_(id) !== token) throw new Error('bad token');
  return id;
}

var REPLY_FIELDS_ = 'id,content,createdTime,deleted,action,author(displayName,me)';
var COMMENT_FIELDS_ = 'id,content,createdTime,resolved,author(displayName,me),replies(' + REPLY_FIELDS_ + ')';

function mapReply_(x) {
  return { id: x.id, text: x.content, author: x.author && x.author.displayName, mine: !!(x.author && x.author.me), time: x.createdTime };
}

function mapComment_(c) {
  var m = MARK_RE.exec(c.content || '');
  var quote = '';
  if (m) { try { quote = JSON.parse(m[1]).q || ''; } catch (e) {} }
  return {
    id: c.id, text: (c.content || '').replace(MARK_RE, ''), quote: quote, resolved: !!c.resolved,
    author: c.author && c.author.displayName, mine: !!(c.author && c.author.me), time: c.createdTime,
    // a resolve/reopen is stored by Drive as an empty reply: hide those and deleted replies
    replies: (c.replies || []).filter(function (x) { return !x.deleted && x.content; }).map(mapReply_)
  };
}

// Called from the browser via google.script.run.
function dhvListComments(token) {
  var id = fileFromToken_(token);
  var out = [], page = null;
  do {
    var r = Drive.Comments.list(id, {
      fields: 'nextPageToken,comments(' + COMMENT_FIELDS_ + ')',
      includeDeleted: false, pageSize: 100, pageToken: page || undefined
    });
    out = out.concat(r.comments || []);
    page = r.nextPageToken;
  } while (page);
  return out.map(mapComment_);
}

// The write calls below return only what changed; the browser updates its list itself.
function dhvAddComment(token, text, quote) {
  var id = fileFromToken_(token);
  text = String(text || '').trim();
  if (!text) throw new Error('empty comment');
  var body = text;
  if (quote) body += '\n\n[dhv:' + JSON.stringify({ q: String(quote).substring(0, 500) }) + ']';
  return mapComment_(Drive.Comments.create({ content: body }, id, { fields: COMMENT_FIELDS_ }));
}

function checkId_(v) {
  v = String(v || '');
  if (!v || v.length > 300 || /[\s\/\\?#]/.test(v)) throw new Error('bad id: ' + v.substring(0, 40));
  return v;
}

function dhvReply(token, commentId, text) {
  var id = fileFromToken_(token);
  text = String(text || '').trim();
  if (!text) throw new Error('empty reply');
  return mapReply_(Drive.Replies.create({ content: text }, id, checkId_(commentId), { fields: REPLY_FIELDS_ }));
}

// Drive only lets you delete your own comments and replies (and the file owner delete any).
function dhvDeleteComment(token, commentId) {
  Drive.Comments.remove(fileFromToken_(token), checkId_(commentId));
  return true;
}

function dhvDeleteReply(token, commentId, replyId) {
  Drive.Replies.remove(fileFromToken_(token), checkId_(commentId), checkId_(replyId));
  return true;
}

function dhvResolve(token, commentId, resolved) {
  Drive.Replies.create({ action: resolved ? 'resolve' : 'reopen' }, fileFromToken_(token), checkId_(commentId), { fields: 'id' });
  return true;
}

// Runs in the browser. Floating button + side panel; select text on the page, then "Comment on selection".
function dhvCommentsClient_() {
  var token = window.DHV_TOKEN, list = [], quote = '';
  var css = document.createElement('style');
  css.textContent = '#dhv-c-btn{position:fixed;left:16px;bottom:16px;z-index:2147483646;background:#1a73e8;color:#fff;border:0;border-radius:20px;padding:8px 14px;font:14px Arial,sans-serif;cursor:pointer;box-shadow:0 2px 6px rgba(0,0,0,.3)}' +
    '#dhv-c-pan{position:fixed;top:0;right:0;bottom:0;width:320px;max-width:90vw;z-index:2147483647;background:#fff;color:#202124;border-left:1px solid #ccc;box-shadow:-2px 0 8px rgba(0,0,0,.2);font:14px/1.4 Arial,sans-serif;display:none;flex-direction:column;direction:ltr;text-align:left}' +
    '#dhv-c-pan *{box-sizing:border-box}#dhv-c-pan .h{padding:10px 12px;border-bottom:1px solid #ddd;display:flex;justify-content:space-between;font-weight:bold}' +
    '#dhv-c-list{flex:1;overflow:auto;padding:8px 12px}.dhv-c{border-bottom:1px solid #eee;padding:8px 0}.dhv-c .q{border-left:3px solid #fbbc04;padding-left:6px;color:#555;cursor:pointer;margin-bottom:4px}' +
    '.dhv-c .m{color:#777;font-size:12px}.dhv-c.r{opacity:.5}.dhv-c .acts a{color:#1a73e8;cursor:pointer}#dhv-c-form{padding:10px 12px;border-top:1px solid #ddd}' +
    '#dhv-c-form textarea{width:100%;height:70px}#dhv-c-form button{margin-top:6px;padding:6px 12px}#dhv-c-sel{color:#555;margin-bottom:6px;font-size:12px}';
  document.head.appendChild(css);
  var btn = document.createElement('button'); btn.id = 'dhv-c-btn'; btn.textContent = 'Comments';
  var pan = document.createElement('div'); pan.id = 'dhv-c-pan';
  pan.innerHTML = '<div class="h"><span>Comments</span><span id="dhv-c-x" style="cursor:pointer">\u2715</span></div><div id="dhv-c-list">Loading\u2026</div>' +
    '<div id="dhv-c-form"><div id="dhv-c-sel"></div><textarea id="dhv-c-txt" placeholder="Add a comment"></textarea><br><button id="dhv-c-go">Comment</button> <span id="dhv-c-err" style="color:#b3261e"></span></div>';
  document.body.appendChild(btn); document.body.appendChild(pan);
  var $ = function (i) { return document.getElementById(i); };
  function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : s; return d.innerHTML; }
  var openReply = null;
  function render() {
    var l = $('dhv-c-list');
    if (!list.length) { l.textContent = 'No comments yet.'; return; }
    l.innerHTML = list.map(function (c, i) {
      var acts = '<a data-a="reply" data-i="' + i + '">Reply</a> · <a data-a="resolve" data-i="' + i + '">' + (c.resolved ? 'Reopen' : 'Resolve') + '</a>' +
        (c.mine ? ' · <a data-a="del" data-i="' + i + '">Delete</a>' : '');
      return '<div class="dhv-c' + (c.resolved ? ' r' : '') + '">' + (c.quote ? '<div class="q" data-i="' + i + '">' + esc(c.quote) + '</div>' : '') +
        '<div>' + esc(c.text) + '</div><div class="m">' + esc(c.author) + ' · ' + esc((c.time || '').substring(0, 10)) + (c.resolved ? ' · resolved' : '') + '</div>' +
        c.replies.map(function (r, k) {
          return '<div style="margin:4px 0 0 12px"><div>' + esc(r.text) + '</div><div class="m">' + esc(r.author) + (r.mine ? ' · <a data-a="delr" data-i="' + i + '" data-k="' + k + '">Delete</a>' : '') + '</div></div>';
        }).join('') +
        '<div class="m acts">' + acts + '</div>' +
        (openReply === i ? '<div style="margin-top:6px"><textarea class="dhv-rt" style="width:100%;height:50px"></textarea><button class="dhv-rg" data-i="' + i + '">Reply</button> <button class="dhv-rc">Cancel</button> <span class="dhv-re" style="color:#b3261e"></span></div>' : '') +
        '</div>';
    }).join('');
  }
  // Optimistic update: the panel changes at once; the server call runs behind it. On failure
  // the message is shown and the list is reloaded from Drive so the panel is never left wrong.
  function act(fn, args, done) {
    var h = google.script.run.withSuccessHandler(function (r) { if (done) done(r); })
      .withFailureHandler(function (e) { alert((e && e.message) || 'Failed'); load(); });
    h[fn].apply(h, [token].concat(args));
  }
  function load() {
    google.script.run.withSuccessHandler(function (r) { list = r; render(); })
      .withFailureHandler(function (e) { $('dhv-c-list').textContent = 'Could not load comments: ' + (e && e.message || e); }).dhvListComments(token);
  }
  function setSel(t) { quote = t; $('dhv-c-sel').textContent = t ? 'On: \u201c' + (t.length > 80 ? t.substring(0, 80) + '\u2026' : t) + '\u201d' : 'General comment (select text on the page to attach one)'; }
  btn.onclick = function () { pan.style.display = 'flex'; setSel(String(window.getSelection()).trim()); load(); };
  $('dhv-c-x').onclick = function () { pan.style.display = 'none'; };
  document.addEventListener('mouseup', function () {
    var t = String(window.getSelection()).trim();
    if (t && pan.style.display === 'flex' && !pan.contains(window.getSelection().anchorNode)) setSel(t);
  });
  $('dhv-c-list').onclick = function (e) {
    var t = e.target, q = t.closest && t.closest('.q');
    if (q && window.find) { window.getSelection().removeAllRanges(); window.find(list[q.getAttribute('data-i')].quote, false, false, true); return; }
    var a = t.getAttribute && t.getAttribute('data-a'), i = +t.getAttribute('data-i'), c = list[i];
    if (a === 'reply') { openReply = i; render(); var ta = document.querySelector('.dhv-rt'); if (ta) ta.focus(); }
    else if (a === 'resolve') run('dhvResolve', [c.id, !c.resolved]);
    else if (a === 'del') { if (confirm('Delete this comment and its replies?')) run('dhvDeleteComment', [c.id]); }
    else if (a === 'delr') { if (confirm('Delete this reply?')) run('dhvDeleteReply', [c.id, c.replies[+t.getAttribute('data-k')].id]); }
    else if (t.className === 'dhv-rc') { openReply = null; render(); }
    else if (t.className === 'dhv-rg') {
      var txt = document.querySelector('.dhv-rt').value.trim(); if (!txt) return;
      t.disabled = true; openReply = null;
      run('dhvReply', [c.id, txt], function (m) { t.disabled = false; var er = document.querySelector('.dhv-re'); if (er) er.textContent = m; });
    }
  };
  $('dhv-c-go').onclick = function () {
    var t = $('dhv-c-txt').value.trim(); if (!t) return;
    var tmp = { id: null, text: t, quote: quote, resolved: false, author: 'You', mine: true, time: new Date().toISOString(), replies: [] };
    list.push(tmp); $('dhv-c-txt').value = ''; setSel(''); render();
    var box = $('dhv-c-list'); box.scrollTop = box.scrollHeight;
    google.script.run.withSuccessHandler(function (r) { for (var k in r) tmp[k] = r[k]; render(); })
      .withFailureHandler(function (e) { alert((e && e.message) || 'Failed'); load(); }).dhvAddComment(token, t, tmp.quote);
  };
  $('dhv-c-list').onclick = function (e) {
    var t = e.target, q = t.closest && t.closest('.q');
    if (q && window.find) { window.getSelection().removeAllRanges(); window.find(list[q.getAttribute('data-i')].quote, false, false, true); return; }
    var a = t.getAttribute && t.getAttribute('data-a'), i = +t.getAttribute('data-i'), c = list[i];
    if (a && !c.id && a !== 'reply') return; // still being saved
    if (a === 'reply') { if (!c.id) return; openReply = i; render(); var ta = document.querySelector('.dhv-rt'); if (ta) ta.focus(); }
    else if (a === 'resolve') { c.resolved = !c.resolved; render(); act('dhvResolve', [c.id, c.resolved]); }
    else if (a === 'del') { if (confirm('Delete this comment and its replies?')) { list.splice(i, 1); render(); act('dhvDeleteComment', [c.id]); } }
    else if (a === 'delr') {
      var k = +t.getAttribute('data-k'), r = c.replies[k];
      if (r.id && confirm('Delete this reply?')) { c.replies.splice(k, 1); render(); act('dhvDeleteReply', [c.id, r.id]); }
    }
    else if (t.className === 'dhv-rc') { openReply = null; render(); }
    else if (t.className === 'dhv-rg') {
      var txt = document.querySelector('.dhv-rt').value.trim(); if (!txt) return;
      var rep = { id: null, text: txt, author: 'You', mine: true, time: new Date().toISOString() };
      c.replies.push(rep); openReply = null; render();
      act('dhvReply', [c.id, txt], function (r) { for (var k2 in r) rep[k2] = r[k2]; render(); });
    }
  };
  setSel('');
}
