#!/bin/sh
# Build a clean Chrome Web Store package from an explicit whitelist (nothing else can leak in).
set -e
cd "$(dirname "$0")/.."
VER=$(python3 -I -c 'import json;print(json.load(open("manifest.json"))["version"])')
OUT="../drive-html-viewer-$VER.zip"
FILES="manifest.json background.js content.js config.js options.js help.html viewer.html viewer.js sandbox.html sandbox.js managed_schema.json
icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png icons/grey16.png icons/grey32.png icons/grey48.png icons/grey128.png"
for f in $FILES; do [ -f "$f" ] || { echo "MISSING: $f"; exit 1; }; done
# Leak guard: no private deployment URL may ship, and the default viewer address must stay empty.
if grep -nE 'macros/(a/)?[^"]*esh\.com|script\.google\.com/a/' $FILES; then echo "LEAK: org-specific script URL in package"; exit 1; fi
grep -qE '^const VIEWER_URL = "";' config.js || { echo "LEAK: config.js VIEWER_URL must be empty"; exit 1; }
rm -f "$OUT"
zip -q -X "$OUT" $FILES
echo "$OUT"
