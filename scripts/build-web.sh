#!/bin/sh
# Builds the customer web app into ./web, so one server can serve the API, the install page
# and the app. Used on the hosting service; on your own computer the server reads the build
# straight from ../brigride-mobile/dist instead.
set -e

REPO="${WEB_APP_REPO:-https://github.com/KhalidIbrahem/BrugRide-Mobile.git}"
REF="${WEB_APP_REF:-main}"

rm -rf .web-src web
git clone --depth 1 --branch "$REF" "$REPO" .web-src
(cd .web-src && npm ci --include=dev && npx --no-install expo export -p web)
mv .web-src/dist web
rm -rf .web-src
test -f web/index.html
echo "Web app built into ./web"
