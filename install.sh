#!/usr/bin/env bash
# Build and install NetMeter for the current user.
set -euo pipefail

UUID="netmeter@gnome-extensions.local"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD="$ROOT/build"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"

cd "$ROOT"

rm -rf "$BUILD"
mkdir -p "$BUILD"
cp metadata.json extension.js prefs.js stylesheet.css LICENSE README.md "$BUILD"/
cp -r lib schemas icons "$BUILD"/
glib-compile-schemas "$BUILD/schemas"

rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$BUILD"/. "$DEST"/

echo "Installed NetMeter to $DEST"

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Enabled NetMeter."
else
    echo "Could not enable automatically (is GNOME Shell running in this session?)."
    echo "Enable it from the Extensions app after restarting the shell."
fi

echo
echo "On Wayland: log out and back in."
echo "On X11: press Alt+F2, type r, press Enter."
