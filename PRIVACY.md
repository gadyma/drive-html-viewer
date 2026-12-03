# Privacy Policy – Drive HTML Viewer

_Last updated: 3 December 2026_

## What the extension does
Drive HTML Viewer lets you open HTML files stored in Google Drive as rendered web pages instead of plain text.

## Data we collect
The developer does **not** collect, store, sell or share any personal data. The extension has no analytics, advertising or tracking, and it sends nothing to the developer.

## How your data is handled
- **File ID.** When you click "View as HTML", the extension reads the ID of the Google Drive file you selected or opened, from the Drive page you are on. It opens a new tab at your organization's viewer web app (a Google Apps Script), passing that file ID in the address.
- **The viewer web app.** The web app is operated by your organization (or by you). It reads the file using your own Google account and your existing Drive permissions, and shows it to you. You can only view files you already have access to.
- **Comments.** The viewer web app can show and add comments on the file you are viewing. Comments are stored as ordinary Google Drive comments on that file, under your own Google account, and are visible to the people who can see that file in Drive, exactly as comments written in Drive itself. This needs a broader Google permission for the web app (the Drive scope, instead of read-only). Comments are never sent to the developer or to any other service.
- **Fallback viewer.** If no viewer web app is configured, the extension fetches the chosen file directly in your browser, using your own signed-in Drive session, and displays it locally. Nothing is sent to any other server.
- **Stored setting.** The extension saves one setting, the address of the viewer web app, in Chrome's extension storage (which Chrome may sync with your Google account if you use Chrome sync), or it is set by your administrator through managed policy. Nothing else is stored.

## Permissions and why they are needed
- **Access to drive.google.com:** to show the "View as HTML" button on Drive pages, identify which file is selected or open, and enable the toolbar icon only on Drive pages.
- **Access to drive.usercontent.google.com:** used only by the fallback viewer to read the file you chose.
- **contextMenus:** to add "View as HTML" to the right-click menu on Drive file links.
- **storage:** to save the viewer web app address.

## Third parties
The extension does not use third-party services. The viewer web app runs on Google Apps Script and is subject to Google's own terms and privacy policy.

## Changes
If this policy changes, the updated version will be posted at this address with a new date.

## Contact
Questions about this policy: open an issue at https://github.com/gadyma/drive-html-viewer/issues
