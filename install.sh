#!/usr/bin/env bash
# Link these extensions into pi's extensions directory. Safe to re-run.
#   ./install.sh                     install everything
#   ./install.sh --only audit,scout  install just these (plus shared)
#   ./install.sh --except wrapped    install all but these
#   ./install.sh --uninstall         remove the links this script made
#   ./install.sh --force             replace links that point somewhere else
# Update with `git pull`: the links point into this clone. Run /reload in pi afterwards.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions"
only="" except="" uninstall=0 force=0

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
cat <<MSG

Done. Run /reload in pi (or restart it).
Optional: bash-background hands long commands to the process tool:
  pi install npm:@aliou/pi-processes
MSG
