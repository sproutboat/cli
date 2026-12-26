/**
 * The POSIX `sh` the CLI runs on the box over ssh, one script per step. Each takes its inputs as positional arguments
 * (never spliced into the text) and answers in `key=value` lines. They need `curl` and `flock` (util-linux) and nothing else
 * that a systemd Linux with the installer's own requirements lacks.
 */
import { BUNDLE_PATH } from "./host-stage";
import { KEPT_DIR } from "./host-stamp";

/** The kept bundle in a release, relative to the release root. */
export const KEPT_BUNDLE = `${KEPT_DIR}/${BUNDLE_PATH}`;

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

/**
 * Where this box is: system, installed layout (read from the service unit), version, listen address, daemon answers. The unit's
 * last non-empty ExecStart= is the one systemd runs (an empty one resets the earlier lines), so that is the one read.
 */
export const PROBE = `
echo "uname=$(uname -s) $(uname -m)"
[ "$(uname -s)" = Linux ] || exit 0
case $(uname -m) in x86_64|amd64|aarch64|arm64) ;; *) exit 0 ;; esac
for t in curl flock tar sha256sum; do
  if command -v $t >/dev/null 2>&1; then echo "has_$t=1"; else echo "has_$t=0"; fi
done
unit=\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/sproutd.service
[ -f "$unit" ] || { echo "installed=0"; exit 0; }
line=$(sed -n 's/^ExecStart=//p' "$unit" | grep -v '^$' | tail -n 1)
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
  if [ -x "$share/current/bun/bun" ] && [ -f "$share/current/kit/compile" ]; then echo "compiler=1"; else echo "compiler=0"; fi
  echo "build_root=$share/builds"
fi
if command -v systemd-run >/dev/null 2>&1; then echo "systemd_run=1"; else echo "systemd_run=0"; fi
if ls -d "\${XDG_CACHE_HOME:-$HOME/.cache}"/sproutd/kit-*/zig-* >/dev/null 2>&1; then echo "kit_cache=1"; else echo "kit_cache=0"; fi
echo "mem_available_kib=$(sed -n 's/^MemAvailable: *\\([0-9]*\\) kB.*/\\1/p' /proc/meminfo 2>/dev/null)"
uid=$(id -u)
low=
walk() {
  p=$1
  while [ -n "$p" ] && [ "$p" != /sys/fs ] && [ "$p" != /sys ]; do
    v=$(cat "$p/memory.max" 2>/dev/null) || v=
    case $v in ''|max|*[!0-9]*) ;; *) if [ -z "$low" ] || [ "$v" -lt "$low" ]; then low=$v; fi ;; esac
    p=\${p%/*}
  done
}
walk "/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service"
walk "/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null)"
echo "mem_max=$low"
${API}
reply GET /status
echo "status_code=$code"
echo "status_body=$body"
reply POST /reload/sproutboat-probe-none
echo "reload_code=$code"
echo "reload_body=$body"
`;

/**
 * Takes the app's lock for as long as the session lives: the lock is an fd of the process that waits on stdin. After HELD it
 * names what was not there before, of folder, releases and lock, so that `ABANDON` can leave the rest.
 */
export const LOCK = `
umask 077
d=$1/$2
made=
[ -e "$d" ] || made="$made folder"
[ -e "$d/releases" ] || made="$made releases"
[ -e "$d/.deploy.lock" ] || made="$made lock"
mkdir -p "$d" || exit 70
exec 9>>"$d/.deploy.lock" || exit 70
flock -n 9 || { echo BUSY; exit 0; }
echo "HELD$made"
exec cat >/dev/null
`;

/** What the app's folder holds: owner marker, the release behind current, releases, other files, the names of its secrets. */
export const APP_STATE = `
d=$1/$2
if [ ! -d "$d" ]; then echo "exists=0"; exit 0; fi
echo "exists=1"
echo "owner=$(head -n 1 "$d/.owner" 2>/dev/null)"
if [ -L "$d/current" ]; then
  to=$(readlink "$d/current")
  case $to in "$d"/*) to=\${to#"$d"/} ;; esac
  to=\${to#./}
  echo "current=\${to%/}"
elif [ -d "$d/current" ]; then echo "current_is_directory=1"
elif [ -e "$d/current" ]; then echo "current_is_file=1"; fi
names=
if [ -e "$d/releases" ] || [ -L "$d/releases" ]; then
  names=$(ls -1 "$d/releases/" 2>/dev/null) || echo "releases_unreadable=1"
fi
echo "releases=$(printf '%s\\n' "$names" | grep -E '^[0-9]{8}T[0-9]{6}Z(\\.[0-9]+)?$' | sort | tr '\\n' ',')"
echo "releases_other=$(printf '%s\\n' "$names" | grep -vE '^([0-9]{8}T[0-9]{6}Z(\\.[0-9]+)?(\\.tmp)?)?$' | head -n 6 | tr ',\\n' '?,')"
other=0
for f in "$d"/* "$d"/.[!.]*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  case \${f##*/} in releases|current|secrets.env|.dev.vars|.owner|.owner.tmp|.deploy.lock|.current.new) ;; *) other=1 ;; esac
done
echo "other=$other"
echo "secrets=$(cat "$d/secrets.env" "$d/.dev.vars" 2>/dev/null | sed -n 's/^[[:space:]]*\\(export[[:space:]][[:space:]]*\\)\\{0,1\\}\\([A-Za-z_][A-Za-z0-9_]*\\)[[:space:]]*=.*/\\2/p' | sort -u | tr '\\n' ',')"
`;

/**
 * Unpacks the tar on stdin into releases/TS.tmp, checks module.so against the sha256 sent (and the kept bundle against $5, when
 * it is set), then renames it into place.
 */
export const UPLOAD = `
set -eu
umask 077
r=$1/$2/releases
ts=$3
bsha=\${5:-}
mkdir -p "$r"
rm -rf "$r"/*.tmp
t=$r/$ts.tmp
mkdir "$t"
tar -xf - -C "$t"
[ -f "$t/module.so" ] || { echo "the upload has no module.so" >&2; rm -rf "$t"; exit 65; }
got=$(sha256sum "$t/module.so" | cut -d' ' -f1)
[ "$got" = "$4" ] || { echo "module.so changed in transit" >&2; rm -rf "$t"; exit 65; }
if [ -n "$bsha" ]; then
  [ -f "$t/${KEPT_BUNDLE}" ] || { echo "the upload has no ${KEPT_BUNDLE}" >&2; rm -rf "$t"; exit 65; }
  got=$(sha256sum "$t/${KEPT_BUNDLE}" | cut -d' ' -f1)
  [ "$got" = "$bsha" ] || { echo "the bundle changed in transit" >&2; rm -rf "$t"; exit 65; }
fi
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

/**
 * After a run that put nothing live: removes what that run made and nothing else. $3 is its release id (or empty); $4 to $6 are 1
 * when it made the folder, releases/ and the lock file; $7 is 1 when it wrote the owner marker and $8 is the line from before.
 */
export const ABANDON = `
umask 077
d=$1/$2
case $3 in
  ''|.*|*[!0-9TZ.]*) ;;
  *)
    for l in "$d/current" "$d/.current.new"; do
      if [ "$(readlink "$l" 2>/dev/null)" = "releases/$3" ]; then rm -f "$l"; fi
    done
    rm -rf "$d/releases/$3" "$d/releases/$3.tmp" ;;
esac
if [ "$7" = 1 ]; then
  rm -f "$d/.owner.tmp"
  if [ "$(head -n 1 "$d/.owner" 2>/dev/null)" = cli ]; then
    if [ -n "$8" ]; then printf '%s\\n' "$8" >"$d/.owner.tmp" && mv -f "$d/.owner.tmp" "$d/.owner"
    else rm -f "$d/.owner"; fi
  fi
fi
if [ "$5" = 1 ]; then rmdir "$d/releases" 2>/dev/null; fi
if [ "$6" = 1 ]; then rm -f "$d/.deploy.lock"; fi
if [ "$4" = 1 ]; then rmdir "$d" 2>/dev/null; fi
if [ -e "$d" ]; then echo "folder=kept"; else echo "folder=removed"; fi
`;

/** Unpacks the project tar on stdin into <root>/NAME/TS/NAME, the build folder: outside the apps folder, which the daemon scans, and named after the app because the compile cache keys on that name. */
export const STAGE_BUILD = `
set -eu
umask 077
rm -rf "$1/$2"
d=$1/$2/$3/$2
mkdir -p "$d"
tar -xf - -C "$d"
echo "dir=$d"
`;

/**
 * Puts the record under `deploy` in build.json ($1), with `sproutd` and `abi` from the kit's manifest ($3) beside the record the
 * CLI sent ($2). Exit 3: written, but the manifest could not be read, so those two are missing.
 */
const STAMP_JS = [
  'const fs=require("fs");const [f,stamp,kit]=process.argv.slice(1);',
  'const j=JSON.parse(fs.readFileSync(f,"utf8"));const d=JSON.parse(stamp);let m;',
  'try{m=JSON.parse(fs.readFileSync(kit,"utf8"))}catch{}',
  'const s=typeof m?.version==="string"?{sproutd:m.version}:{};const a=typeof m?.abi==="string"?{abi:m.abi}:{};',
  'const {bundle,...rest}=d;j.deploy={...rest,...s,...a,...("bundle" in d?{bundle}:{})};',
  'fs.writeFileSync(f+".new",JSON.stringify(j,null,2)+"\\n");fs.renameSync(f+".new",f);',
  "process.exit(s.sproutd&&a.abi?0:3)",
].join("");

/**
 * Compiles the staged project with sproutd build into releases/TS.tmp and, when that works, copies the kept bundle and the assets,
 * checks module.so and the bundle again and renames the folder into place. The box-wide flock is an fd the compile inherits; the
 * scope caps the compile's memory. It prints key=value lines, build= among them, and exits 0 for every answer a compile can give.
 */
export const BUILD_ON_BOX = `
umask 077
apps=$1; name=$2; ts=$3; src=$4; bin=$5; cap=$6; root=$7; stamp=$8; bun=$9
kitm=\${10}; bsha=\${11}
shift 11
r=$apps/$name/releases
out=$r/$ts.tmp
log=$root/$name/$ts.log
mark=$root/$name/$ts.started
for a in "$@"; do
  case $a in /*|*..*|.sproutboat|.sproutboat/*) echo "bad asset path $a" >&2; exit 64 ;; esac
done
mkdir -p "$r" || exit 70
rm -rf "$r"/*.tmp
exec 8>>"$root/.build.lock" || exit 70
flock -w 900 8 || { echo "build=busy"; exit 0; }
: >"$log"
XDG_RUNTIME_DIR=/run/user/$(id -u)
export XDG_RUNTIME_DIR
systemd-run --user --scope --quiet -p MemoryMax="\${cap}M" sh -c 'echo started >"$1"; exec "$2" build "$3" --out "$4"' sh "$mark" "$bin" "$src" "$out" >>"$log" 2>&1
code=$?
tailed() { tail -n 12 "$log" | sed 's/^/log=/'; }
if [ ! -f "$mark" ]; then
  rm -rf "$out"
  echo "build=noscope"
  tailed
  exit 0
fi
echo "exit=$code"
if [ "$code" -ne 0 ]; then
  rm -rf "$out"
  echo "build=failed"
  tailed
  exit 0
fi
if [ ! -s "$out/module.so" ] || [ ! -f "$out/build.json" ]; then
  rm -rf "$out"
  echo "build=nomodule"
  tailed
  exit 0
fi
sha=$(sha256sum "$out/module.so" | cut -d' ' -f1)
if [ -n "$bsha" ]; then
  mkdir -p "$out/.sproutboat"
  rm -rf "$out/${KEPT_DIR}"
  cp -R "$src/${KEPT_DIR}" "$out/${KEPT_DIR}" 2>>"$log"
  got=$(sha256sum "$out/${KEPT_BUNDLE}" 2>/dev/null | cut -d' ' -f1)
  if [ "$got" != "$bsha" ]; then
    rm -rf "$out"
    echo "build=bundlechanged"
    tailed
    exit 0
  fi
fi
for a in "$@"; do
  mkdir -p "$out/$(dirname "$a")"
  rm -rf "\${out:?}/$a"
  cp -R "$src/$a" "$out/$a"
done
again=$(sha256sum "$out/module.so" | cut -d' ' -f1)
if [ "$again" != "$sha" ]; then
  rm -rf "$out"
  echo "build=changed"
  exit 0
fi
if [ -n "$stamp" ]; then
  if [ -x "$bun" ]; then
    "$bun" -e '${STAMP_JS}' "$out/build.json" "$stamp" "$kitm" 2>>"$log"
    code=$?
  else
    code=1
  fi
  case $code in
    0) ;;
    3) echo "stamp=partial" ;;
    *) rm -f "$out/build.json.new"; echo "stamp=failed" ;;
  esac
fi
mv "$out" "$r/$ts"
echo "sha=$sha"
echo "build=ok"
tailed
`;

/** The build.json of one release, for the stamp it holds (a release without one answers nothing). */
export const READ_BUILD_JSON = `
case $3 in *[!0-9TZ.]*) exit 0 ;; esac
head -c 65536 "$1/$2/releases/$3/build.json" 2>/dev/null
exit 0
`;

/** The build folder of one app: the staged project, the log and the marker. Another app's folder stays. */
export const CLEAN_BUILD = `
rm -rf "$1/$2"
echo cleaned
`;

/**
 * SQL on one of an app's D1 files, beside the running app: WAL, 5 s busy timeout, one transaction. $1 state, $2 app, $3 binding,
 * $4 the install's Bun, $5 write or read. Statements come as JSON on stdin; the answer is one JSON line. A capture database is
 * refused, because a write from here would be missing from the capture.
 */
export const D1_RUN = `
umask 077
state=$1; name=$2; binding=$3; bun=$4; mode=$5
data=$state/data/$name
db=$data/d1/$binding.sqlite
if [ -e "$db.ltx" ] || [ -e "$db.ltx.lock" ] || grep -qsE "^capture(-scope)? $name( |$)" "$state/data/.sproutd/apps"; then
  echo '{"ok":false,"refused":"capture"}'
  exit 0
fi
[ -x "$bun" ] || bun=$(command -v bun) || { echo '{"ok":false,"refused":"no-bun"}'; exit 0; }
exec "$bun" -e '
const fs = require("fs");
const { Database } = require("bun:sqlite");
const [file, mode] = process.argv.slice(1);
const say = (value) => console.log(JSON.stringify(value));
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const existed = fs.existsSync(file);
if (!existed && mode !== "write") {
  say({ ok: false, error: "no such table: the database file does not exist yet", statement: 0 });
  process.exit(0);
}
let db;
try {
  if (!existed) fs.mkdirSync(require("path").dirname(file), { recursive: true });
  db = new Database(file, { create: true });
  if (!existed) db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
} catch (error) {
  say({ ok: false, refused: "open", error: String(error && error.message || error) });
  process.exit(0);
}
const results = [];
let at = 0;
try {
  db.run(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
  for (const entry of input.statements) {
    at = entry.at;
    const started = performance.now();
    const query = db.query(entry.sql);
    const bound = (entry.params || []).map((param) => (typeof param === "boolean" ? Number(param) : param));
    const rows = query.columnNames.length > 0 ? query.all(...bound) : [];
    if (query.columnNames.length === 0) query.run(...bound);
    results.push({ results: rows, success: true, meta: { duration: Math.round(performance.now() - started) } });
  }
  db.run("COMMIT");
  say({ ok: true, results });
} catch (error) {
  try {
    db.run("ROLLBACK");
  } catch (_) {}
  say({ ok: false, error: String(error && error.message || error), statement: at });
} finally {
  db.close();
}
' "$db" "$mode"
`;
