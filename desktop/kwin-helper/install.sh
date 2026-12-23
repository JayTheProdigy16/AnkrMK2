#!/bin/sh
# Install (or rebuild) Cua's KWin target helper for this user, so Cua Driver can send input to one
# exact window on KDE Plasma. Run again after a KWin upgrade. Nothing outside the user profile
# (the helper, and glib for gdbus if it is missing) and kwinrc changes; /etc/nixos is untouched.
#   install.sh              build against <nixpkgs>' KWin, put it in ~/.nix-profile, load it
#   install.sh --uninstall  unload it, take it out of the profile
set -eu
here=$(cd "$(dirname "$0")" && pwd)
nix() { command nix --extra-experimental-features 'nix-command flakes' "$@"; }
effects() { busctl --user call org.kde.KWin /Effects org.kde.kwin.Effects "$@"; }
name=cua_kwin_target_helper

remove_old() { nix profile remove cua-kwin-target-helper >/dev/null 2>&1 || true; }

if [ "${1:-}" = --uninstall ]; then
  effects unloadEffect s "$name" >/dev/null 2>&1 || true
  kwriteconfig6 --file kwinrc --group Plugins --key "${name}Enabled" --delete
  remove_old
  echo "Removed. Cua Driver can no longer send input on KDE."
  exit
fi

# KWin loads only a helper built for the KWin that runs.
running=$(systemctl --user show plasma-kwin_wayland.service -p ExecStart --value | grep -o '/nix/store/[^/ ]*-kwin-[^/ ]*' | head -1)
wanted=$(nix-instantiate --eval -E 'with import <nixpkgs> {}; kdePackages.kwin.outPath' | tr -d '"')
if [ "$running" != "$wanted" ]; then
  echo "The running KWin ($running) is not <nixpkgs>' KWin ($wanted)." >&2
  echo "After a NixOS upgrade, log out and back in first, then run this again." >&2
  exit 1
fi
out=$(nix-build "$here/default.nix" --no-out-link)
# Cua Driver finds the helper with gdbus (glib); without it the helper looks missing and input is refused.
command -v gdbus >/dev/null || nix profile add "$(nix-build "<nixpkgs>" -A glib.bin --no-out-link)"
remove_old
nix profile add "$out"
effects unloadEffect s "$name" >/dev/null 2>&1 || true
effects loadEffect s "$name" | grep -q true || { echo "KWin did not load the helper." >&2; exit 1; }
kwriteconfig6 --file kwinrc --group Plugins --key "${name}Enabled" true
echo "Cua KWin helper loaded (protocol $(busctl --user call org.cua.KWinTarget /org/cua/KWinTarget org.cua.KWinTarget GetVersion | cut -d' ' -f2)); KWin starts it with every session."
