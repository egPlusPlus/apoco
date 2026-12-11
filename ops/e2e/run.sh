#!/usr/bin/env bash
# Runs inside the e2e container (ops/e2e/Dockerfile); started by scripts/e2e-linux.
#   apoco-e2e-run install          stdin: tar of package.json + package-lock.json. npm ci into the
#                                  node_modules volume once, under a lock, and fetch Electron.
#   apoco-e2e-run test [args...]   stdin: tar of the source. Build, run Playwright with args, copy
#                                  test-results and playwright-report to /out, exit with its code.
#   apoco-e2e-run visual-capture NAME   stdin: a tar of tool.tar and NAME.tar. Builds NAME's tree
#                                  and captures every screen and state of it (tests/visual,
#                                  from tool.tar) into /out/captures/NAME.tar. If the capture
#                                  fails, leaves /out/visual/NAME.capture-failed instead.
#   apoco-e2e-run visual-compare NAME...   stdin: tool.tar. Compares the first NAME's capture
#                                  (the base; each from /out/captures/NAME.tar) with each
#                                  other one; with one NAME, only checks its selectors. Reports
#                                  and the differing screenshots go to /out/visual/NAME/, and
#                                  /out/visual/NAME.status holds each check's exit code.
#                                  scripts/check-no-visual-change runs both, one visual-capture
#                                  container per build at the same time, then one visual-compare.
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
  visual-capture)
    name=${2:?apoco-e2e-run visual-capture: name the build}
    IN=/tmp/visual-in
    CAPTURE=/tmp/visual-captures/$name
    # Under /work so the build and the tool resolve packages from /work/node_modules.
    VISUAL=/work/.visual
    mkdir -p "$IN" "$VISUAL/tool" "$VISUAL/build" /out/visual /out/captures
    tar -xf - -C "$IN"
    tar -xf "$IN/tool.tar" -C "$VISUAL/tool"
    # The tree is built in /work itself, as the test mode builds (Next.js won't read packages
    # from outside its project folder), then moved aside so only the tool is in the way.
    tar -xf "$IN/$name.tar" -C /work
    echo "visual: building $name"
    npm run -s build
    find /work -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .visual \
      -exec mv -t "$VISUAL/build" {} +
    cd "$VISUAL/tool"
    echo "visual: capturing $name"
    status=0
    # A large screen, so the fixed-size window is never clipped by it.
    APOCO_VISUAL_APP="$VISUAL/build" APOCO_VISUAL_CAPTURE="$CAPTURE" \
      dbus-run-session -- bash -euo pipefail -c '
        eval "$(printf "e2e-throwaway" | gnome-keyring-daemon --unlock --components=secrets | sed "s/^/export /")"
        exec xvfb-run --auto-servernum --server-args="-screen 0 1920x1200x24" -- \
          npx playwright test -c tests/visual/playwright.config.ts --project capture
      ' || status=$?
    if [ "$status" != 0 ]; then
      touch "/out/visual/$name.capture-failed"
      # Playwright's error context (the page's accessibility tree when the step failed).
      [ ! -d /tmp/visual-playwright ] || cp -R /tmp/visual-playwright "/out/visual/$name.playwright"
      exit "$status"
    fi
    # Written whole, then renamed: a capture that was cut short never looks finished.
    tar -cf "/out/captures/$name.tar.part" -C "$CAPTURE" .
    mv "/out/captures/$name.tar.part" "/out/captures/$name.tar"
    ;;
  visual-compare)
    shift
    [ "$#" -ge 1 ] || { echo "apoco-e2e-run visual-compare: name at least one build" >&2; exit 2; }
    CAPTURES=/tmp/visual-captures
    VISUAL=/work/.visual
    mkdir -p "$VISUAL/tool" /out/visual
    tar -xf - -C "$VISUAL/tool"
    cd "$VISUAL/tool"
    CONFIG=tests/visual/playwright.config.ts
    # A build whose capture failed, or was never made, has no tar here.
    captured() { [ -f "/out/captures/$1.tar" ]; }
    for name in "$@"; do
      captured "$name" || continue
      mkdir -p "$CAPTURES/$name"
      tar -xf "/out/captures/$name.tar" -C "$CAPTURES/$name"
    done
    base=$1
    worst=0
    for name in "$@"; do
      # With other builds, the base is only compared against.
      [ "$name" != "$base" ] || [ "$#" = 1 ] || continue
      mkdir -p "/out/visual/$name"
      code=0
      if ! captured "$name" || ! captured "$base"; then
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
    ;;
  *)
    echo "usage: apoco-e2e-run install | test [playwright args...] | visual-capture NAME | visual-compare NAME..." >&2
    exit 2
    ;;
esac
