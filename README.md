# Drive HTML Viewer

See HTML files stored in **Google Drive** as real web pages instead of plain text, without downloading them.

Drive previews `.html` files as source code. This project adds a **View as HTML** button to Drive that opens the file rendered, with the images, fonts, stylesheets, scripts and links to other pages that sit in the same Drive folder.

![A rendered page opened from Drive](docs/screenshot-rendered.jpg)

It has two parts:

| Part | What it is | Where |
|---|---|---|
| **Viewer web app** | A Google Apps Script that reads the file with the viewer's own Drive permissions and renders it | `apps-script/` |
| **Chrome extension** | A thin launcher: button, toolbar icon and right-click entry on Drive pages that open the viewer | repo root |

Without a viewer web app the extension still works in a basic fallback mode (the HTML file only, no sibling images or styles).

## Installation

### 1. Deploy the viewer web app (about 5 minutes)

1. Go to [script.google.com](https://script.google.com) and create a **New project**.
2. Replace the contents of `Code.gs` with [`apps-script/Code.gs`](apps-script/Code.gs).
3. Open **Project Settings** (gear icon), tick **Show "appsscript.json" manifest file in editor**, and replace its contents with [`apps-script/appsscript.json`](apps-script/appsscript.json).
   - Google Workspace: keep `"access": "DOMAIN"` so anyone in your organization can use it.
   - Personal Google account: change it to `"MYSELF"` (only you) or `"ANYONE"` (anyone signed in to Google).
4. Click **Deploy → New deployment**, choose the gear icon and **Web app**, then set:
   - **Execute as:** *User accessing the web app* (each viewer sees only files they already have access to)
   - **Who has access:** matches step 3
5. Click **Deploy** and authorize it. The manifest requests the full Drive scope and the Advanced Drive service (v3), which are needed for [comments](#comments). On a personal account Google shows "hasn't verified this app": click **Advanced → Go to …** to continue.
6. Copy the **Web app URL** (it ends with `/exec`), or just the deployment ID (`AKfy…`).

> **After any change to `Code.gs`** you must publish it: **Deploy → Manage deployments → pencil icon → Version: New version → Deploy**. Saving in the editor does not update the live `/exec` URL. (**Deploy → Test deployments** gives a `/dev` URL that always runs the latest saved code.)

Quick test: open `<your /exec URL>` in a browser. You should see a "Paste a Drive link" page.

### 2. Install the Chrome extension

**From the Chrome Web Store:** _(link to be added when published)_

**Or load it unpacked (developer mode):**
1. Download this repo (**Code → Download ZIP**) or `git clone` it.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the repo folder (the one containing `manifest.json`).
3. Pin the extension from the puzzle-piece menu.
4. **Refresh any Google Drive tabs that were already open.** Chrome only adds the extension's button to pages loaded after it was installed or updated, so an old tab keeps the previous version (or none) until you reload it.

### 3. Point the extension at your viewer

The extension finds the viewer address in this order:

1. **Organization policy** (Chrome managed policy, see below)
2. **Your own setting:** right-click the extension icon → **Options** → paste the `/exec` URL or deployment ID → **Save**
3. **Default** in [`config.js`](config.js) (`VIEWER_URL`), always empty in the published package

Only `https://script.google.com/…` addresses are accepted.

## Using it

1. Open an HTML file in Google Drive (select it in the list, or open its preview).
2. Click the blue **View as HTML** button at the bottom right, **or** the toolbar icon, **or** right-click a Drive file link → **View as HTML**.
3. The page opens in a new tab.

The toolbar icon is orange on Drive pages and grey everywhere else.

Keep related files together: images, CSS and scripts in the same folder (or its subfolders) as the HTML file load automatically, and links such as `<a href="other.html">` between pages in the folder work.

You can also open the viewer directly:

| URL | Effect |
|---|---|
| `<exec URL>?id=<FILE_ID>` | Render a file |
| `<exec URL>?folder=<FOLDER_ID>` | List the HTML files and subfolders in a folder |
| `<exec URL>?folder=<ID>&path=a/b.html` | Render by relative path (used for page links) |
| `…&comments=0` | Hide the comments panel |
| `…&raw=1` | Render without inlining anything (diagnostics) |
| `…&debug=1` | Show script errors and page stats in a banner on the rendered file (diagnostics) |
| `<exec URL>` | Paste-a-link page |

## Security model

HTML files can contain scripts, and the viewer runs them as **you** (the web app executes as the accessing user). Protections built in:

- **Folder confinement:** relative paths (`../x`) can never climb above the folder of the opened file, so a page cannot pull in files from elsewhere in your Drive.
- **Typed inlining:** only `.js` files are inlined as scripts, `.css` as stylesheets, and images, fonts and media as assets.
- **Content-Security-Policy:** rendered pages cannot send data out with `fetch`/XHR/WebSocket or form posts. To change or disable it, set the script property `DHV_CSP` (Project Settings → Script properties) to another policy, or to `off`. Pages that call external APIs need this.
- **Untrusted-owner prompt:** files owned by someone outside your domain (or, on personal accounts, by anyone but you) ask for confirmation before they run.

Still: only open HTML from people you trust, and keep the web app's access at your organization, never "Anyone".

## Comments

Every rendered page has a **Comments** button at the bottom left. It opens a side panel with the file's Drive comments and replies, and lets you add one.

- Comments are stored as **native Google Drive comments on the file itself**, so they also show in Drive's own comment panel, with Drive's notifications and permissions. Nothing is stored anywhere else.
- To attach a comment to a passage, select the text on the page first. The passage is appended to the comment as a marker like `[dhv:{"q":"…"}]` (the viewer hides it; Drive's own panel shows it). Click a quoted passage in the panel to jump to it.
- Each comment has **Reply**, **Resolve / Reopen** and (for your own comments and replies) **Delete**. Drive only lets you delete your own comments, and the file owner can delete any.
- Who can do what follows the file's Drive sharing: viewers can read comments, people with **Commenter** access or higher can add them. Someone with view-only access gets an error when they try to post.
- Comments need the `drive` scope and the Advanced Drive service (both in [`apps-script/appsscript.json`](apps-script/appsscript.json)). After updating an existing deployment, publish a **New version** and let each user accept the new permission prompt once.
- Add `&comments=0` to the viewer URL to hide the panel.

A ready-made sample site is in [`store-assets/demo/`](store-assets/demo/): upload that folder to Drive and open its `index.html` to try the viewer.

## Rolling it out to an organization

1. Share the Drive folders with the people who need them. The viewer only shows what each person can already open.
2. Package the extension: `tools/build_zip.sh` (writes `../drive-html-viewer-<version>.zip`).
3. Upload it in the [Chrome Web Store developer console](https://chrome.google.com/webstore/devconsole) and set **Distribution → Visibility** to **Private** (trusted testers or your domain).
4. In the Google Admin console go to **Devices → Chrome → Apps & extensions**, add the extension by ID, and set it to **Force install**.
5. Under **Policy for extensions** set the viewer address so nobody has to configure it:
   ```json
   { "viewerUrl": { "Value": "https://script.google.com/macros/s/<DEPLOYMENT_ID>/exec" } }
   ```
   (On a Google Workspace domain the deployment URL may look like `https://script.google.com/a/macros/<your-domain>/s/<DEPLOYMENT_ID>/exec`. Use whatever **Manage deployments** shows.)

The policy only applies to the Chrome Web Store copy of the extension. An unpacked copy loaded from this folder is configured in **Options** instead.

If you later redeploy under a new deployment ID, update this policy value. No new extension release is needed.

## Updating the viewer script

The extension and the viewer script are released separately. **The Chrome extension only needs a new Web Store release when the extension itself changes.** Changes to `apps-script/Code.gs` never do.

To pick up a new script version:
1. Copy the latest [`apps-script/Code.gs`](apps-script/Code.gs) (and [`appsscript.json`](apps-script/appsscript.json) if it changed) from this repository into your Apps Script project.
2. **Deploy → Manage deployments → pencil → Version: New version → Deploy**. Editing the existing deployment keeps the same `/exec` URL, so the extension and any admin policy keep working.
3. If the release notes mention a new permission, each user accepts a one-time prompt the next time they open the viewer.

The latest script is always on the `main` branch of this repository.

## How it works

- The viewer reads the HTML with `DriveApp`, embeds fonts, CSS, JS and small assets, and rewrites links to sibling pages.
- Photos (jpg, png, gif, webp, bmp, avif) are **not** embedded. They are replaced with signed tokens and loaded lazily through `google.script.run` (up to 8 MB each), including images that page JavaScript sets from `data-*` attributes, JSON gallery data or `innerHTML`.
- Tokens are HMAC-signed with a secret kept in the script's properties, so a viewed page can only request images the server handed out for that page.
- The page runs inside Apps Script's sandboxed iframe.
- Comments call the Drive v3 comments API as the viewing user. The browser only holds a signed file token, so a page can only comment on the file it was served for.

## Limits and troubleshooting

- Embedded assets are limited to 3 MB each and lazy photos to 8 MB each. Embedding stops after about 15 seconds so a page always opens.
- Only `<img>`, `<source>`, `<video poster>`, favicons, stylesheets, scripts and CSS `url()` are resolved.
- **Videos** (`.mp4`, `.webm`, `.ogv`, `.mov`, `.m4v`, up to 200 MB) are not embedded. Any relative video path (also one built in page JavaScript) becomes a **Play video** overlay. Clicking it downloads the file in 3 MB chunks through `google.script.run` and plays it from a blob; a 20 MB video takes about 20-25 seconds the first time.
- **Blank page, console shows `Invalid left-hand side in assignment`:** Apps Script's iframe minifies inline scripts and mistakes `/*` inside a JS template literal (for example `accept="video/*"`) for a comment. Write it as `video/\x2a` in the page. Add `&debug=1` to the URL for an on-page banner with script errors and page stats.
- **Two projects, one link:** a managed `viewerUrl` points at one specific deployment. Deploy new versions to the project that owns that deployment ID (Deploy → Manage deployments), not to a copy.
- Pages run in a sandboxed iframe, so `localStorage`, cookies and some browser APIs behave differently.
- **Only view HTML you trust.** The page's own scripts run in your browser (inside Apps Script's sandboxed iframe).
- **Page takes minutes or hangs:** make sure you published a **New version** (see above). In Apps Script → **Executions**, the Deployment column should show the newest version number.
- **No "View as HTML" button:** it only appears when an `.html` file is selected or open. Click the file once in the Drive list (the toolbar icon works too).
- **Opens `chrome-extension://…/viewer.html` instead of the viewer, or no Comments button:** the extension has no viewer address in this Chrome profile, so it used the basic fallback, which has no comments. Set it in **Options** or by policy, and check `chrome://policy` to see whether a policy arrived.
- **"Authorization needed" page, or "You do not have permission to call drive.comments.create":** the web app has not been authorized for the Drive scope yet. Open the viewer URL and accept the permission prompt, and make sure you published a **New version**.
- **Wrong account / no access:** you may be signed in to several Google accounts. Use the one that has access to the file.
- Apps Script → **Executions** logs one line per request (sizes, assets handled, time).

## Repository layout

```
manifest.json, background.js, content.js, options.js   Chrome extension (Manifest V3)
help.html, viewer.html, viewer.js, sandbox.*            user guide, fallback viewer
config.js, managed_schema.json                          viewer address default and admin policy schema
icons/                                                  orange (active) and grey (inactive) icons
apps-script/                                            the viewer web app (Code.gs, appsscript.json)
tools/                                                  build_zip.sh, make_icons.py, store asset templates
store-assets/                                           icon, promo tile, demo site for trying it out
PRIVACY.md                                              privacy policy
```

## Development

- Regenerate icons: `python3 -I tools/make_icons.py`
- Build the Web Store package: `tools/build_zip.sh` (bump `version` in `manifest.json` first)

## Privacy

The extension collects no personal data. See [PRIVACY.md](PRIVACY.md).

## License

[MIT](LICENSE)
