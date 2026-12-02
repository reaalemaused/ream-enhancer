#!/usr/bin/env sh
# Build the static, in-browser edition of Ream Enhancer for GitHub Pages.
#   tools/build_pages.sh [output-dir]      (default: ./site)
# Processing runs on the visitor's device (FFmpeg WebAssembly in web/vendor);
# premium codes are checked by the Supabase Edge Function in supabase/functions/premium.
set -e
cd "$(dirname "$0")/.."
OUT="${1:-site}"
PREMIUM_URL="${REAM_PREMIUM_URL:-https://rdvbaosqjrzdrckfmnsn.supabase.co/functions/v1/premium}"
mkdir -p "$OUT"
cp -R web/. "$OUT/"
sed -i.bak \
  -e 's|data-mode="server"|data-mode="browser"|' \
  -e "s|<meta name=\"ream-premium\" content=\"\">|<meta name=\"ream-premium\" content=\"$PREMIUM_URL\">|" \
  "$OUT/index.html" && rm -f "$OUT/index.html.bak"
touch "$OUT/.nojekyll"
echo "Built $OUT (premium check: $PREMIUM_URL)"
