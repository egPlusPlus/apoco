#!/usr/bin/env bash
# Runs inside the e2e container (ops/e2e/Dockerfile); started by scripts/e2e-linux.
#   apoco-e2e-run install          stdin: tar of package.json + package-lock.json. npm ci into the
#                                  node_modules volume once, under a lock, and fetch Electron.
#   apoco-e2e-run test [args...]   stdin: tar of the source. Build, run Playwright with args, copy
#                                  test-results and playwright-report to /out, exit with its code.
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
  *)
    echo "usage: apoco-e2e-run install | test [playwright args...]" >&2
    exit 2
    ;;
esac
