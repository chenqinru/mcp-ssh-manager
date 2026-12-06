#!/usr/bin/env bash
# Check the packaged app and its matching DMG, after launch and before hashing.
# Usage: scripts/verify-mac-build.sh [path/to/SSH Manager.app] [adhoc|notarized]
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:-$ROOT/desktop/electron/dist/mac-arm64/SSH Manager.app}"
MODE="${2:-adhoc}"
FAIL=0
pass() { printf '  \033[32m✓\033[0m %s\n' "$1"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$1"; FAIL=1; }

case "$MODE" in
  adhoc|notarized) ;;
  *) echo "Unknown signing mode: $MODE (expected adhoc or notarized)"; exit 1 ;;
esac
[ -d "$APP" ] || { echo "No app at: $APP"; exit 1; }
echo "Checking $APP ($MODE)"
echo

PLIST="$APP/Contents/Info.plist"
EXPECTED_ID=$(node -p 'require(process.argv[1]).desktopAppId' "$ROOT/package.json")
ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST")
if [ -n "$EXPECTED_ID" ] && [ "$ID" = "$EXPECTED_ID" ]; then
  pass "bundle identifier is $ID"
else
  fail "bundle identifier is '$ID', expected '$EXPECTED_ID'"
fi

APP_VERSION=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$PLIST")
APP_ARCH=$(lipo -archs "$APP/Contents/MacOS/SSH Manager" 2>/dev/null)
case "$APP_ARCH" in
  x86_64) APP_ARCH=x64 ;;
  arm64) ;;
  *) fail "unexpected application architecture: '$APP_ARCH'" ;;
esac
DMG=$(find "$(dirname "$APP")/.." -maxdepth 1 -name "*-${APP_VERSION}-${APP_ARCH}.dmg" -type f -print -quit)
if [ -n "$DMG" ]; then
  pass "found the matching ${APP_ARCH} DMG for ${APP_VERSION}"
else
  fail "no matching ${APP_ARCH} DMG for version ${APP_VERSION}"
fi

if [ "$MODE" = notarized ]; then
  SIG=$(codesign -dv --verbose=2 "$APP" 2>&1)
  case "$SIG" in
    *"Authority=Developer ID Application"*) pass "signed with a Developer ID Application certificate" ;;
    *) fail "missing Developer ID Application signature" ;;
  esac

  if codesign --verify --deep --strict "$APP" 2>/dev/null; then
    pass "the app and its contents have valid signatures"
  else
    fail "signature verification failed"
  fi

  if GK=$(spctl --assess --type execute -vvv "$APP" 2>&1); then
    pass "Gatekeeper accepts the app"
  else
    fail "Gatekeeper rejects the app: $(head -2 <<<"$GK" | tr '\n' ' ')"
  fi

  if xcrun stapler validate "$APP" >/dev/null 2>&1; then
    pass "the notarization ticket is stapled to the app"
  else
    fail "no stapled ticket on the app"
  fi

  if [ -n "$DMG" ]; then
    if xcrun stapler validate "$DMG" >/dev/null 2>&1; then
      pass "the notarization ticket is stapled to the DMG"
    else
      fail "the matching DMG has no stapled ticket"
    fi
    if codesign --verify --strict "$DMG" >/dev/null 2>&1 \
      && spctl --assess --type open --context context:primary-signature "$DMG" >/dev/null 2>&1; then
      pass "the DMG signature is valid and Gatekeeper accepts it"
    else
      fail "DMG signature verification failed"
    fi
  fi
fi

# --- it carries all of itself ------------------------------------------------
ENGINE="$APP/Contents/Resources/engine"
COUNT=$(find "$ENGINE/node_modules" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')
if [ "${COUNT:-0}" -ge 50 ]; then
  pass "the engine has its dependencies ($COUNT packages)"
else
  fail "the engine has $COUNT packages — it will die on 'Cannot find package'"
fi

for module in dotenv ssh2 @modelcontextprotocol; do
  if [ -e "$ENGINE/node_modules/$module" ]; then
    pass "  $module is present"
  else
    fail "  $module is MISSING"
  fi
done

if [ -f "$ENGINE/dist/ui/index.html" ]; then
  pass "the interface is bundled"
else
  fail "no dist/ui — the window would load nothing"
fi

# --- the local shell ---------------------------------------------------------
# node-pty runs spawn-helper for every pseudo-terminal it opens, and the npm
# tarball ships it as 644. Without the bit, the first local shell dies on
# `posix_spawnp failed` — in the packaged build only, because a developer's
# checkout usually has a chmod'd copy from somewhere.
HELPER=$(find "$APP/Contents/Resources" -name spawn-helper -type f -print -quit 2>/dev/null)
if [ -z "$HELPER" ]; then
  fail "no local shell in this build (node-pty is not packaged)"
elif [ -x "$HELPER" ]; then
  pass "the local shell's spawn helper is executable"
else
  fail "spawn-helper is not executable — every local shell would fail to start"
fi

# --- the pieces the app reads at runtime -------------------------------------
ASAR="$APP/Contents/Resources/app.asar"
# `asar` is a dependency of electron-builder, so it lives under the desktop
# shell and not at the repository root — `npx --no-install asar` from here
# finds nothing and this check quietly degraded to a warning, in CI included.
ASAR_BIN="$ROOT/desktop/electron/node_modules/.bin/asar"
ASAR_LIST=$(
  if [ -x "$ASAR_BIN" ]; then "$ASAR_BIN" list "$ASAR" 2>/dev/null
  else npx --no-install asar list "$ASAR" 2>/dev/null
  fi || true
)
case "$ASAR_LIST" in
  *trayTemplate.png*) pass "the menu-bar icon is in the asar" ;;
  '')                 fail "could not read the asar (is @electron/asar installed?)" ;;
  *)                  fail "trayTemplate.png is not packaged — there would be no menu bar item" ;;
esac

echo
if [ "$FAIL" -eq 0 ]; then
  printf '\033[32mReady to publish.\033[0m\n'
else
  printf '\033[31mNot shippable yet — see the failures above.\033[0m\n'
  exit 1
fi
