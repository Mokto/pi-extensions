#!/usr/bin/env bash
# Link these extensions into pi's extensions directory. Safe to re-run.
#   ./install.sh                     install everything
#   ./install.sh --only audit,scout  install just these (plus shared)
#   ./install.sh --except wrapped    install all but these
#   ./install.sh --uninstall         remove the links this script made
#   ./install.sh --force             replace links that point somewhere else
# Also installs what the chosen extensions need: playwright-core and its headless
# browser for ui-screenshot, @aliou/pi-processes for bash-background (needs npm and pi).
# Update with `git pull`: the links point into this clone. Run /reload in pi afterwards.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions"
# Pinned by the private repo's pi/install.sh; export.sh fills these in.
PLAYWRIGHT_VERSION="1.64.0"
PROCESSES_VERSION="0.14.0"
only="" except="" selected=" " uninstall=0 force=0

while [ $# -gt 0 ]; do
  case "$1" in
    --only) only=",$2,"; shift 2 ;;
    --except) except=",$2,"; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    --force) force=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$DEST"
for src in "$REPO"/extensions/*/; do
  src="${src%/}"; name="$(basename "$src")"
  # shared has no entrypoint; the others import it as ../shared/.
  if [ "$name" != shared ]; then
    [ -z "$only" ] || [[ "$only" == *",$name,"* ]] || continue
    [[ "$except" != *",$name,"* ]] || continue
  fi
  selected="$selected$name "
  link="$DEST/$name"
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$src" ]; then
    [ "$uninstall" -eq 0 ] || { rm "$link"; echo "removed $name"; }
    continue
  fi
  [ "$uninstall" -eq 0 ] || continue
  if [ -e "$link" ] || [ -L "$link" ]; then
    if [ "$force" -eq 1 ] && [ -L "$link" ]; then rm "$link"
    else echo "skipped $name: $link already exists (--force replaces a link, never a directory)" >&2; continue; fi
  fi
  ln -s "$src" "$link"
  echo "linked $name"
done

[ "$uninstall" -eq 1 ] && exit 0

warn() { echo "WARNING: $*" >&2; }
wants() { [[ "$selected" == *" $1 "* ]]; }
NPM_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/npm"

if wants ui-screenshot; then
  if command -v npm >/dev/null 2>&1; then
    mkdir -p "$NPM_DIR"
    # ui-screenshot loads playwright-core from this directory (extensions get no npm install of their own).
    (cd "$NPM_DIR" && npm install --no-fund --no-audit --ignore-scripts "playwright-core@$PLAYWRIGHT_VERSION") \
      && node "$NPM_DIR/node_modules/playwright-core/cli.js" install --only-shell --no-remove --no-progress chromium \
      || warn "playwright setup failed; ui_screenshot won't run. Retry: ./install.sh --only ui-screenshot"
  else
    warn "npm not found; ui_screenshot needs playwright-core in $NPM_DIR"
  fi
fi

if wants bash-background; then
  if command -v pi >/dev/null 2>&1; then
    pi install "npm:@aliou/pi-processes@$PROCESSES_VERSION" \
      || warn "pi-processes install failed; bash-background stays in the foreground. Retry: pi install npm:@aliou/pi-processes"
  else
    warn "pi not found; run: pi install npm:@aliou/pi-processes (bash-background needs it)"
  fi
fi

echo; echo "Done. Run /reload in pi (or restart it)."
