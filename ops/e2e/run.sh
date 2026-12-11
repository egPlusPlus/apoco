#!/usr/bin/env bash
# Runs inside the e2e container (ops/e2e/Dockerfile); started by scripts/e2e-linux.
#   apoco-e2e-run install          stdin: tar of package.json + package-lock.json. npm ci into the
#                                  node_modules volume once, under a lock, and fetch Electron.
#   apoco-e2e-run test [args...]   stdin: tar of the source. Build, run Playwright with args, copy
#                                  test-results and playwright-report to /out, exit with its code.
#   apoco-e2e-run visual NAME...    stdin: a tar of tool.tar and NAME.tar for each NAME. Builds
#                                  each NAME's tree, captures every screen and state of each
#                                  (tests/visual, from tool.tar), then compares the first NAME (the
#                                  base) with each other one; with one NAME, only captures and
#                                  checks its selectors. Reports and the differing screenshots go
#                                  to /out/visual/NAME/, and /out/visual/NAME.status holds each
#                                  check's exit code. scripts/check-no-visual-change runs this.
set -euo pipefail
cd /work

case "${1:-}" in
  install)
    tar -xf - package.json package-lock.json
    exec 9>node_modules/.apoco-e2e-lock
    flock 9
    if [ ! -f node_modules/.apoco-e2e-installed ]; then
      find node_modules -mindepth 1 -maxdepth 1 ! -name .apoco-e2e-lock -exec rm -rf {} +
      npm ci --no-audit --no-fund
      touch node_modules/.apoco-e2e-installed
    fi
    # Electron fetches its binary the first time the package is resolved; do it here, while the
    # volume is writable and the network is on (the test run has neither).
    node -e "require('electron')"
    ;;
  test)
    shift
    tar -xf -
    npm run -s build
    status=0
    # Same as CI: a D-Bus session with an unlocked gnome-keyring (throwaway password), so
    # safeStorage uses libsecret, and a virtual X display.
    dbus-run-session -- bash -euo pipefail -c '
      eval "$(printf "e2e-throwaway" | gnome-keyring-daemon --unlock --components=secrets | sed "s/^/export /")"
      exec xvfb-run --auto-servernum -- npx playwright test "$@"
    ' bash "$@" || status=$?
    for dir in test-results playwright-report; do
      [ -d "$dir" ] && cp -R "$dir" /out/
    done
    exit "$status"
    ;;
  visual)
    shift
    [ "$#" -ge 1 ] || { echo "apoco-e2e-run visual: name at least one build" >&2; exit 2; }
    IN=/tmp/visual-in
    CAPTURES=/tmp/visual-captures
    # Under /work so the builds and the tool resolve packages from /work/node_modules.
    VISUAL=/work/.visual
    mkdir -p "$IN" "$CAPTURES" "$VISUAL/tool" "$VISUAL/builds" /out/visual
    tar -xf - -C "$IN"
    tar -xf "$IN/tool.tar" -C "$VISUAL/tool"
    # Each tree is built in /work itself, as the test mode builds (Next.js won't read packages
    # from outside its project folder), then moved aside so the next one starts clean.
    for name in "$@"; do
      find /work -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .visual -exec rm -rf {} +
      tar -xf "$IN/$name.tar" -C /work
      echo "visual: building $name"
      npm run -s build
      mkdir "$VISUAL/builds/$name"
      find /work -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .visual \
        -exec mv -t "$VISUAL/builds/$name" {} +
    done
    cd "$VISUAL/tool"
    # Captures each build, then compares; run inside the keyring and display below.
    cat >/tmp/visual-run.sh <<'SCRIPT'
set -euo pipefail
CONFIG=tests/visual/playwright.config.ts
CAPTURES=/tmp/visual-captures
base=$1
for name in "$@"; do
  echo "visual: capturing $name"
  code=0
  APOCO_VISUAL_APP="/work/.visual/builds/$name" APOCO_VISUAL_CAPTURE="$CAPTURES/$name" \
    npx playwright test -c "$CONFIG" --project capture || code=$?
  if [ "$code" != 0 ]; then
    touch "/out/visual/$name.capture-failed"
    # Playwright's error context (the page's accessibility tree when the step failed).
    [ ! -d /tmp/visual-playwright ] || cp -R /tmp/visual-playwright "/out/visual/$name.playwright"
  fi
done
worst=0
for name in "$@"; do
  # With other builds, the base is only compared against.
  [ "$name" != "$base" ] || [ "$#" = 1 ] || continue
  mkdir -p "/out/visual/$name"
  code=0
  if [ -f "/out/visual/$name.capture-failed" ] || [ -f "/out/visual/$base.capture-failed" ]; then
    code=3
  elif [ "$name" = "$base" ]; then
    APOCO_VISUAL_HEAD="$CAPTURES/$name" APOCO_VISUAL_REPORT="/out/visual/$name" \
      npx playwright test -c "$CONFIG" --project compare || code=$?
  else
    APOCO_VISUAL_BASE="$CAPTURES/$base" APOCO_VISUAL_HEAD="$CAPTURES/$name" \
      APOCO_VISUAL_REPORT="/out/visual/$name" \
      npx playwright test -c "$CONFIG" --project compare || code=$?
  fi
  echo "$code" >"/out/visual/$name.status"
  [ "$code" = 0 ] || worst=1
done
exit "$worst"
SCRIPT
    status=0
    # A large screen, so the fixed-size window is never clipped by it.
    dbus-run-session -- bash -euo pipefail -c '
      eval "$(printf "e2e-throwaway" | gnome-keyring-daemon --unlock --components=secrets | sed "s/^/export /")"
      exec xvfb-run --auto-servernum --server-args="-screen 0 1920x1200x24" -- bash /tmp/visual-run.sh "$@"
    ' bash "$@" || status=$?
    exit "$status"
    ;;
  *)
    echo "usage: apoco-e2e-run install | test [playwright args...] | visual NAME..." >&2
    exit 2
    ;;
esac
