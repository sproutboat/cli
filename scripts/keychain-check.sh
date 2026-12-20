#!/bin/bash
# Real macOS keychain check for the sproutboat CLI login store.
# Prints no key. Uses a fresh clone of the CLI in a temp folder; changes nothing in your own checkouts.
#   bash check.sh            # the current main
#   bash check.sh <ref>      # a tag, branch or commit (for example the release candidate)
set -u
REF=${1:-main}
DIR=$(mktemp -d /tmp/sb-cli-check.XXXXXX)
say() { printf '%s\n' "$*"; }

git clone -q https://github.com/sproutboat/cli.git "$DIR/cli" && git -C "$DIR/cli" checkout -q "$REF" || { say "RESULT: setup-failed (clone or checkout)"; exit 1; }
(cd "$DIR/cli" && bun install --frozen-lockfile >/dev/null 2>&1) || { say "RESULT: setup-failed (bun install)"; exit 1; }
SB() { bun "$DIR/cli/src/main.ts" "$@"; }
COMMIT=$(git -C "$DIR/cli" rev-parse --short HEAD)
CONF="$HOME/Library/Preferences/sproutboat/logins.json"

# prints the keychain item name of each keychain login in logins.json ("<host>/<slug>", or "<host>" for a login with no team), no keys
items() {
  [ -f "$CONF" ] || return 0
  bun -e '
    const j = JSON.parse(await Bun.file(process.argv[1]).text());
    for (const p of Object.values(j.profiles ?? {})) {
      const url = p.endpoint ?? p.apiUrl;
      let host = url; try { host = new URL(url).host } catch {}
      const teams = Object.entries(p.teams ?? {});
      for (const [slug, team] of teams) if ((team.store ?? p.store) === "keychain") console.log(`${host}/${slug}`);
      if (teams.length === 0 && p.store === "keychain") console.log(host);
    }' "$CONF"
}
# attributes only: no -w and no -g, so it never reads or prints the key and never prompts
in_keychain() { security find-generic-password -s sproutboat-cli -a "$1" >/dev/null 2>&1 && echo yes || echo no; }
report() {
  say "logins.json present: $([ -f "$CONF" ] && echo yes || echo no)"
  if [ -f "$CONF" ]; then
    say "logins.json mode: $(stat -f '%Lp' "$CONF")"
    say "key-like fields in logins.json (count): $(grep -c '"token"' "$CONF")"
  fi
  # older CLI files, in both places an older CLI used (names only, never the content)
  local d f; for d in "$HOME/Library/Preferences/sproutboat" "$HOME/.config/sproutboat"; do
    for f in credentials.json profiles.json; do say "old file $d/$f: $([ -f "$d/$f" ] && echo present || echo absent)"; done
  done
  local it; while IFS= read -r it; do [ -n "$it" ] && say "keychain item sproutboat-cli / $it: $(in_keychain "$it")"; done < <(items)
}

say "== CLI commit $COMMIT (ref $REF), macOS $(sw_vers -productVersion)"
say "== before login"
report
say
say "== step 1: login (a browser opens; approve it; this replaces the key for that team with a fresh one)"
SB login; say "login exit: $?"
say
say "== after login"
report
say
say "== step 2: whoami (the 'store' lines show where each key lives) and profile list (every profile, no keys)"
SB whoami 2>&1 | grep -i -E "store|keychain|plain file|not checked|not moved|logged in|team|✓|✗|!" ; say "whoami exit: ${PIPESTATUS[0]}"
SB profile list 2>&1 | grep -v -i -E "sbk_|token" ; say "profile list exit: ${PIPESTATUS[0]}"
say
say "== step 3: logout (revokes the key on the Cloud and removes it from the keychain)"
BEFORE_ITEMS=$(items)
SB logout; say "logout exit: $?"
say
say "== after logout"
report
# logout removes one team: only the items that left logins.json must be gone; the others are still logged in
AFTER_ITEMS=$(items)
if [ -n "$BEFORE_ITEMS" ]; then
  while IFS= read -r it; do
    [ -n "$it" ] || continue
    if grep -qxF "$it" <<<"$AFTER_ITEMS"; then say "still logged in (kept): $it: keychain item $(in_keychain "$it")"
    else say "gone from keychain after logout: $it: $([ "$(in_keychain "$it")" = no ] && echo yes || echo NO)"; fi
  done <<<"$BEFORE_ITEMS"
fi
say
say "Done. To stay logged in run: bun $DIR/cli/src/main.ts login   (or use your normal sproutboat after the release)"
say "Temp clone: $DIR (delete it when you are done: rm -rf $DIR)"
