#!/bin/sh
# Installs or updates the job board's panel in the Herdr App on this computer:
#
#   curl -fsSL https://raw.githubusercontent.com/larrychannon/herdr-job-board/main/app/install.sh | sh
#
# It downloads this repository's main branch and copies app/job-board into the App's mods folder
# (~/.config/herdr-app/mods, or $HERDR_APP_HOME/mods). A running App picks it up by itself.
# Nothing else is changed, and nothing runs in the background.
set -eu

# All in a function, called on the last line: half a download runs nothing.
main() {
  archive=${JOB_BOARD_PANEL_ARCHIVE:-https://github.com/larrychannon/herdr-job-board/archive/refs/heads/main.tar.gz}
  app=${HERDR_APP_HOME:-$HOME/.config/herdr-app}
  mod=$app/mods/job-board
  fail() { echo "job board panel: $1" >&2; exit 1; }

  [ -d "$app" ] || fail "no Herdr App settings at $app. Start the Herdr App once, then run this again."
  if [ -e "$mod/main.js" ] && ! grep -q "The job board as a panel of the Herdr App" "$mod/main.js"; then
    fail "$mod is there already and isn't this panel. Move it away, then run this again."
  fi

  tmp=$(mktemp -d "${TMPDIR:-/tmp}/job-board-panel.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "$archive" -o "$tmp/main.tar.gz" || fail "the download failed; nothing was changed."
  tar -xzf "$tmp/main.tar.gz" -C "$tmp" || fail "the download couldn't be unpacked; nothing was changed."
  new=
  for d in "$tmp"/*/app/job-board; do [ -f "$d/main.js" ] && new=$d; done
  [ -n "$new" ] || fail "the download has no panel in it; nothing was changed."

  mkdir -p "$mod"
  # model.js before main.js, which uses it: the App reloads on each change.
  for f in "$new"/*.svg "$new/mod.json" "$new/model.js" "$new/main.js"; do cp "$f" "$mod/"; done
  echo "Installed the job board panel in $mod"
  echo "In the Herdr App, open a space on the machine that has the board, then Search or run > Job board."
}
main
