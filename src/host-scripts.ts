/**
 * The POSIX `sh` the CLI runs on the box over ssh, one script per step. Each takes its inputs as positional arguments
 * (never spliced into the text) and answers in `key=value` lines. They need `curl` and `flock` (util-linux) and nothing else
 * that a systemd Linux with the installer's own requirements lacks.
 */

/** `api METHOD PATH` calls the operator API over its unix socket; the token goes through stdin, never an argument. */
const API = `
api() {
  tok=$(cat "$state/admin.token") || { echo "cannot read $state/admin.token" >&2; return 70; }
  sock=$(cat "$state/admin.path" 2>/dev/null) || sock=
  [ -n "$sock" ] || sock=$state/admin.sock
  printf 'header = "Authorization: Bearer %s"\\n' "$tok" | curl -sS --max-time 120 --unix-socket "$sock" -K - -X "$1" -w '\\n%{http_code}' "http://sproutd$2"
}
reply() {
  out=$(api "$1" "$2" 2>&1) || out=
  code=$(printf '%s' "$out" | tail -n 1)
  body=$(printf '%s' "$out" | sed '$d' | tr '\\n' ' ')
}
`;

/** Where this box is: system, installed layout (read from the service unit), version, listen address, daemon answers. */
export const PROBE = `
echo "uname=$(uname -s) $(uname -m)"
[ "$(uname -s)" = Linux ] || exit 0
case $(uname -m) in x86_64|amd64) ;; *) exit 0 ;; esac
for t in curl flock tar sha256sum; do
  if command -v $t >/dev/null 2>&1; then echo "has_$t=1"; else echo "has_$t=0"; fi
done
unit=\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/sproutd.service
[ -f "$unit" ] || { echo "installed=0"; exit 0; }
line=$(sed -n 's/^ExecStart=//p' "$unit" | head -n 1)
set -f; set -- $line; set +f
bin=$1; shift
apps=; state=; listen=
while [ $# -gt 0 ]; do
  case $1 in
    serve) ;;
    --state) state=$2; shift ;;
    --listen) listen=$2; shift ;;
    -*) ;;
    *) [ -n "$apps" ] || apps=$1 ;;
  esac
  shift
done
echo "installed=1"
echo "bin=$bin"
echo "apps=$apps"
echo "state=$state"
echo "listen=$listen"
share=$(printf '%s' "$bin" | sed 's|/current/daemon/bin/sproutd$||')
if [ "$share" != "$bin" ]; then
  version=$(cat "$share/current/daemon/VERSION" 2>/dev/null) || version=
  [ -n "$version" ] || version=$(basename "$(readlink -f "$share/current")")
  echo "version=$version"
fi
${API}
reply GET /status
echo "status_code=$code"
echo "status_body=$body"
reply POST /reload/sproutboat-probe-none
echo "reload_code=$code"
echo "reload_body=$body"
`;

/** Takes the app's lock for as long as the session lives: the lock is an fd of the process that waits on stdin. */
export const LOCK = `
umask 077
d=$1/$2
mkdir -p "$d" || exit 70
exec 9>>"$d/.deploy.lock" || exit 70
flock -n 9 || { echo BUSY; exit 0; }
echo HELD
exec cat >/dev/null
`;

/** What the app's folder holds: owner marker, the release behind current, releases, other files, the names of its secrets. */
export const APP_STATE = `
d=$1/$2
if [ ! -d "$d" ]; then echo "exists=0"; exit 0; fi
echo "exists=1"
echo "owner=$(head -n 1 "$d/.owner" 2>/dev/null)"
if [ -L "$d/current" ]; then echo "current=$(readlink "$d/current")"
elif [ -e "$d/current" ]; then echo "current_is_directory=1"; fi
echo "releases=$(ls -1 "$d/releases" 2>/dev/null | grep -E '^[0-9]{8}T[0-9]{6}Z(\\.[0-9]+)?$' | sort | tr '\\n' ',')"
other=0
for f in "$d"/* "$d"/.[!.]*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  case \${f##*/} in releases|current|secrets.env|.dev.vars|.owner|.owner.tmp|.deploy.lock|.current.new) ;; *) other=1 ;; esac
done
echo "other=$other"
echo "secrets=$(cat "$d/secrets.env" "$d/.dev.vars" 2>/dev/null | sed -n 's/^[[:space:]]*\\(export[[:space:]][[:space:]]*\\)\\{0,1\\}\\([A-Za-z_][A-Za-z0-9_]*\\)[[:space:]]*=.*/\\2/p' | sort -u | tr '\\n' ',')"
`;

/** Unpacks the tar on stdin into releases/TS.tmp, checks module.so against the sha256 sent, then renames it into place. */
export const UPLOAD = `
set -eu
umask 077
r=$1/$2/releases
ts=$3
mkdir -p "$r"
rm -rf "$r"/*.tmp
t=$r/$ts.tmp
mkdir "$t"
tar -xf - -C "$t"
[ -f "$t/module.so" ] || { echo "the upload has no module.so" >&2; rm -rf "$t"; exit 65; }
got=$(sha256sum "$t/module.so" | cut -d' ' -f1)
[ "$got" = "$4" ] || { echo "module.so changed in transit" >&2; rm -rf "$t"; exit 65; }
mv "$t" "$r/$ts"
echo uploaded
`;

export const SET_OWNER = `
set -eu
umask 077
d=$1/$2
printf '%s\\n' "$3" > "$d/.owner.tmp"
mv -f "$d/.owner.tmp" "$d/.owner"
`;

/** `current` points at releases/ID after this, by a rename, so a scan never sees a missing link. Prints what it pointed at. */
export const SWITCH = `
set -eu
d=$1/$2
[ -d "$d/releases/$3" ] || { echo "no release $3 in $d/releases" >&2; exit 66; }
echo "previous=$(readlink "$d/current" 2>/dev/null || true)"
rm -f "$d/.current.new"
ln -s "releases/$3" "$d/.current.new"
mv -T "$d/.current.new" "$d/current"
`;

export const RELOAD = `
state=$1
${API}
reply POST "/reload/$2"
echo "code=$code"
echo "body=$body"
`;

export const APPS = `
state=$1
${API}
reply GET /apps
echo "code=$code"
echo "body=$body"
`;

/** One request to the daemon on loopback ($1 address, $2 port), routed by Host; prints the status code (000: no answer). */
export const REQUEST = `
code=$(curl -s -o /dev/null --max-time 10 -w '%{http_code}' -H "Host: $3" "http://$1:$2$4") || code=000
echo "status=$code"
`;

/** A release id is the UTC time it was made, sortable as text; a second one in the same second gets .N. */
export const RELEASE_RE = /^\d{8}T\d{6}Z(\.\d+)?$/;

export const REMOVE_RELEASES = `
d=$1/$2
shift 2
for id in "$@"; do
  case $id in ''|*[!0-9TZ.]*) continue ;; esac
  rm -rf "$d/releases/$id"
done
echo removed
`;

/** After a deploy that put nothing live: remove what this run made, and the folder when nothing else is in it. Another tool's owner marker stays. */
export const ABANDON = `
d=$1/$2
[ "$(head -n 1 "$d/.owner" 2>/dev/null)" = cli ] && rm -f "$d/.owner"
rm -f "$d/.owner.tmp" "$d/.current.new" "$d/.deploy.lock"
[ -L "$d/current" ] && rm -f "$d/current"
rm -rf "$d/releases"
rmdir "$d" 2>/dev/null || true
echo abandoned
`;
