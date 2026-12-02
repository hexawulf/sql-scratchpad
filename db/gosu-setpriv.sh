#!/bin/sh
# gosu-compatible shim over util-linux setpriv, installed as /usr/local/sbin/gosu.
#
# The upstream MariaDB image ships gosu, a Go binary whose bundled Go standard
# library carries known CVEs that only a gosu rebuild could fix. The entrypoint
# and healthcheck.sh only use gosu to drop root to another user, which setpriv
# (already in the base image, patched through Ubuntu) does as well. The gosu
# README lists setpriv as the equivalent.
#
# Usage (same as gosu): gosu USER[:GROUP] COMMAND [ARG...]
set -eu

if [ "$#" -lt 2 ]; then
  echo "usage: gosu user-spec command [args]" >&2
  exit 1
fi

spec="$1"
shift

user="${spec%%:*}"
group=''
if [ "$user" != "$spec" ]; then
  group="${spec#*:}"
fi

if ! entry="$(getent passwd "$user")"; then
  echo "gosu: unknown user '$user'" >&2
  exit 1
fi

uid="$(echo "$entry" | cut -d: -f3)"
home="$(echo "$entry" | cut -d: -f6)"

if [ -n "$group" ]; then
  if ! gentry="$(getent group "$group")"; then
    echo "gosu: unknown group '$group'" >&2
    exit 1
  fi
  gid="$(echo "$gentry" | cut -d: -f3)"
  exec env HOME="$home" setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$@"
fi

gid="$(echo "$entry" | cut -d: -f4)"
exec env HOME="$home" setpriv --reuid="$uid" --regid="$gid" --init-groups -- "$@"
