# Linux image for the Electron e2e suite, so Playwright never opens a window on the owner's Mac.
# Mirrors CI's e2e job (.github/workflows/ci.yml). Built and run by scripts/e2e-linux.
FROM node:22-bookworm

# xvfb: virtual display. dbus-x11 + gnome-keyring + libsecret: a real keyring for safeStorage.
# The rest are the shared libraries Electron's Chromium loads, plus fonts so text renders.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb xauth dbus-x11 gnome-keyring libsecret-1-0 \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 \
      libasound2 libxss1 libxshmfence1 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 \
      libxtst6 libx11-xcb1 libpango-1.0-0 libcairo2 \
      fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

# Non-root: Electron's sandbox stays on and runs through user namespaces (see scripts/e2e-linux).
# /work/node_modules exists here so a new named volume mounted on it is owned by node.
RUN mkdir -p /work/node_modules /out && chown -R node:node /work /out
COPY run.sh /usr/local/bin/apoco-e2e-run
USER node
WORKDIR /work
ENV NEXT_TELEMETRY_DISABLED=1 \
    APOCO_ENV=ci \
    XDG_CURRENT_DESKTOP=GNOME
