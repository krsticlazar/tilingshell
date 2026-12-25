#!/usr/bin/env bash
#
# Run the built extension in a nested GNOME Shell that shares neither settings
# nor files with the real session. More monitors can be added from the menu of
# its window. Arguments are passed to gnome-shell.
#
# The state is kept in .dev-session, remove that directory to start afresh.
#
# SPDX-License-Identifier: GPL-3.0-or-later

set -euo pipefail

cd "$(dirname "$0")/.."
UUID=tilingshell@lazarkrstic.com
STATE=${DEV_SESSION_DIR:-$PWD/.dev-session}

[ -f dist/metadata.json ] || { echo "Run 'npm run build' first" >&2; exit 1; }

# sockets of the real session, needed by the window showing the nested shell
REAL_RUNTIME_DIR=${XDG_RUNTIME_DIR:?}
RUNTIME_DIR=$(mktemp -d "$REAL_RUNTIME_DIR/tilingshell-dev.XXXXXX")
cleanup() {
    # never delete through the FUSE mounts of the nested session's services
    for mount in "$RUNTIME_DIR"/{doc,gvfs}; do
        fusermount3 -uz "$mount" 2>/dev/null || true
    done
    rm -rf --one-file-system "$RUNTIME_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP # runs once the nested shell has stopped
case ${WAYLAND_DISPLAY:=wayland-0} in
    /*) ;;
    *) WAYLAND_DISPLAY=$REAL_RUNTIME_DIR/$WAYLAND_DISPLAY ;;
esac
export WAYLAND_DISPLAY PIPEWIRE_RUNTIME_DIR=$REAL_RUNTIME_DIR

# dconf, extensions and everything else is looked up in these directories
export HOME=$STATE/home
export XDG_CONFIG_HOME=$STATE/config XDG_DATA_HOME=$STATE/data
export XDG_CACHE_HOME=$STATE/cache XDG_STATE_HOME=$STATE/state
export XDG_RUNTIME_DIR=$RUNTIME_DIR
unset DISPLAY DBUS_SESSION_BUS_ADDRESS GNOME_SETUP_DISPLAY
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME"

npm run --silent install:extension

# Services started by the nested shell inherit this environment. The private bus
# also replaces the system one, so the nested shell can't reach logind or GDM.
dbus-run-session -- bash -c '
    export DBUS_SYSTEM_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS
    gsettings set org.gnome.shell enabled-extensions "[\"$1\"]"
    gsettings set org.gnome.shell welcome-dialog-last-shown-version 999
    shift
    exec gnome-shell --devkit --wayland "$@"
' bash "$UUID" "$@"
