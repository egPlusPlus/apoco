#!/usr/bin/env bash
# Runs inside the e2e container (ops/e2e/Dockerfile); started by scripts/e2e-linux.
#   apoco-e2e-run install          stdin: tar of package.json + package-lock.json. npm ci into the
#                                  node_modules volume once, under a lock, and fetch Electron.
#   apoco-e2e-run test [args...]   stdin: tar of the source. Build, run Playwright with args, copy
#                                  test-results and playwright-report to /out, exit with its code.
#   apoco-e2e-run visual-capture NAME [PART...]   stdin: a tar of tool.tar and NAME.tar. Builds
#                                  NAME's tree and captures every screen and state of it into
#                                  /out/captures/NAME.tar: the walk's parts (tool.tar's
#                                  tests/visual/walk/*.spec.ts, or only the PARTs named), each
#                                  in a Playwright of its own with its own display and keyring,
#                                  APOCO_VISUAL_PART_JOBS at a time (default 1). If any part
#                                  fails, leaves /out/visual/NAME.capture-failed instead.
#   apoco-e2e-run visual-compare NAME...   stdin: tool.tar. Compares the first NAME's capture
#                                  (the base; each from /out/captures/NAME.tar) with each
#                                  other one; with one NAME, only checks its selectors (with
#                                  APOCO_VISUAL_PARTIAL=1, selectors are never checked). Reports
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
    shift 2
    parts=("$@")
    if [ "${#parts[@]}" = 0 ]; then
      # In reverse name order, which starts the three long tutor-* parts first, so the short
      # ones fill in around them.
      for file in tests/visual/walk/*.spec.ts; do
        part=${file##*/}
        parts=("${part%.spec.ts}" ${parts[@]+"${parts[@]}"})
      done
    fi
    # A part named twice would run twice into the same files, one run's result replacing the other's.
    if [ "$(printf '%s\n' "${parts[@]}" | sort | uniq -d | wc -l)" -gt 0 ]; then
      echo "visual: a part is named twice (${parts[*]})" >&2
      exit 2
    fi
    jobs_max=${APOCO_VISUAL_PART_JOBS:-1}
    STATUS=/tmp/visual-status
    mkdir -p "$STATUS"
    # One part: its own D-Bus session and keyring (kept under its own data folder, so no two
    # daemons share a keyring file) and its own display, large enough that the fixed-size window
    # is never clipped. Its exit code lands in $STATUS/PART.
    run_part() {
      local part=$1 display=$2 code=0
      [ -f "tests/visual/walk/$part.spec.ts" ] || { echo "visual: no part named $part" >&2; echo 2 >"$STATUS/$part"; return; }
      APOCO_VISUAL_APP="$VISUAL/build" APOCO_VISUAL_CAPTURE="$CAPTURE" APOCO_VISUAL_PART="$part" \
        XDG_DATA_HOME="/tmp/visual-home/$part" \
        dbus-run-session -- bash -euo pipefail -c '
          mkdir -p "$XDG_DATA_HOME"
          eval "$(printf "e2e-throwaway" | gnome-keyring-daemon --unlock --components=secrets | sed "s/^/export /")"
          exec xvfb-run --server-num="$1" --server-args="-screen 0 1920x1200x24" -- \
            npx playwright test -c tests/visual/playwright.config.ts "walk/$2\.spec\.ts" \
            --project capture
        ' bash "$display" "$part" 2>&1 | sed -u "s/^/($part) /" || code=$?
      echo "$code" >"$STATUS/$part"
    }
    echo "visual: capturing $name (${parts[*]}; $jobs_max at a time)"
    display=99
    for part in "${parts[@]}"; do
      while [ "$(jobs -rp | wc -l)" -ge "$jobs_max" ]; do wait -n || true; done
      display=$((display + 1))
      run_part "$part" "$display" &
    done
    wait
    status=0
    for part in "${parts[@]}"; do
      code=$(cat "$STATUS/$part" 2>/dev/null || echo 1)
      [ "$code" = 0 ] || { echo "visual: $name's part $part failed (exit $code)"; status=1; }
    done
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
