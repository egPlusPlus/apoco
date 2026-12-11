# Sourced by scripts/e2e-linux and scripts/check-no-visual-change, from the repo root, after they
# set ROOT and define run_step. Builds the e2e image and installs the Linux node_modules into a
# named volume once per lockfile (with network); see scripts/e2e-linux for why it is shaped so.
# Sets IMAGE, VOLUME and RUN (the docker run prefix: no host environment passes through).

docker info >/dev/null 2>&1 || { echo "$(basename "$0"): Docker isn't running" >&2; exit 1; }

# Run by the ID just built: another worktree rebuilding the shared tag can't swap it mid-run.
IMAGE=$(docker build -q -t apoco-e2e ops/e2e)
KEY=$({ cat package-lock.json; echo "$IMAGE"; } | shasum -a 256 | cut -c1-16)
VOLUME="apoco-e2e-nm-$KEY"

RUN=(docker run -i --rm --init --shm-size=1g --security-opt "seccomp=$ROOT/ops/e2e/seccomp.json")

# Dependencies: npm ci once per lockfile, under a lock inside the volume. $NAME must be set.
install_deps() {
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - package.json package-lock.json |
    "${RUN[@]}" --name "$NAME-install" -v "$VOLUME:/work/node_modules" "$IMAGE" apoco-e2e-run install
}

# The files git tracks or would track (so .gitignore'd files, .env included, never enter), that
# exist, NUL-separated.
existing_files() {
  git ls-files -z --cached --others --exclude-standard |
    while IFS= read -r -d '' f; do [ -e "$f" ] && printf '%s\0' "$f"; done
}
