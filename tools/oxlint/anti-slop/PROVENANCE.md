# Provenance of the vendored anti-slop plugin

- Upstream: https://github.com/dmmulroy/anti-slop (MIT, copyright Dillon Mulroy; see `LICENSE` here)
- Revision: `6d538555cb151d4121ed51a27db81890eacf8ae9` (2026-08-18, before upstream's v0.1.1 release on 2026-08-31)
- Source in upstream: `src/` (the same files ship as `skills/install-anti-slop/assets/anti-slop/`)
- Vendored here: 2026-09-03, in the lint migration that added this plugin
- Local changes: none. All 19 files (`index.ts`, 15 rules, 3 shared helpers) are byte-identical to that revision. The
  same files are also identical at `446268e` and `e8100a1` (2026-08-14), so the match does not pin the exact upstream
  commit; the newest identical revision is the one recorded above.
- Not vendored: the opt-in Effect rules (`src/effect/`) and the later rules (`no-array-filter-map`,
  `no-reduce-accumulator-copy`, `require-readable-spacing`).
- Checked on oxlint 1.97.0 with `@oxlint/plugins` 1.97.0: the plugin loads and reports the same findings as on the
  previous pin (oxlint 1.85.0).

## Updating

Replace the files from a newer upstream revision, update the revision line above, and run `bun run lint`. Upstream's
README now recommends `@cloudflare/oxlint-config` over this plugin; the repo uses both (the preset as the baseline,
these 15 rules on top).
