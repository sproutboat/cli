/** Wording for where a key lives: keychain, plain-file fallback, migration and logout removal. */
import type { StoreKind } from "./credentials";
import { KEYCHAIN_SERVICE, keychainLabel } from "./keychain";
import { painter } from "./style";

export type StoreLine = { stream: "out" | "err"; text: string };

/** `✓ saved` value after a login: `macOS keychain: sproutboat-cli / host/team` or `plain file`. */
export function savedStoreValue(store: StoreKind, item: string, system: string = process.platform): string {
  return store === "keychain" ? `${keychainLabel(system)}: ${KEYCHAIN_SERVICE} / ${item}` : "plain file";
}

/** Where one key is now. `oldFile` is set only while the key is still in an older CLI's file, which was just read. */
export type KeyLocation = { slug?: string; store: StoreKind; item: string; oldFile?: string; unchecked?: boolean };

function locationText(entry: KeyLocation, keyPath: string, system: string): string {
  const where =
    entry.oldFile !== undefined
      ? `${entry.oldFile} (saved by an older CLI, not moved yet)`
      : entry.store === "keychain"
        ? savedStoreValue("keychain", entry.item, system)
        : `plain file at ${keyPath}`;
  return entry.unchecked === true ? `${where}, not checked yet` : where;
}

/** The `store` lines in `whoami`: the real place of each key, one line per team when their places differ. */
export function storeLines(
  entries: readonly KeyLocation[],
  keyPath: string,
  system: string = process.platform,
): string[] {
  const places = new Set(entries.map((entry) => locationText(entry, keyPath, system)));
  if (places.size <= 1) return [...places];
  const width = Math.max(0, ...entries.map((entry) => (entry.slug ?? "default").length));
  return entries.map((entry) => `${(entry.slug ?? "default").padEnd(width)}  ${locationText(entry, keyPath, system)}`);
}

/** The plain-file notice: exact wording from FLOW.md, on stderr with the amber `!` mark. */
export function formatPlaintextWarning(
  path: string,
  style: { color: boolean },
  options: { forced?: boolean } = {},
): StoreLine[] {
  const first = options.forced
    ? "saving the key in plain text (--insecure-storage)"
    : "no keychain is available here, so the key is saved in plain text";
  return [
    { stream: "err", text: `${painter(style.color)("33")("!")} ${first}` },
    { stream: "err", text: `  ${path}  (readable by your user only)` },
    { stream: "err", text: "  in CI, use SPROUTBOAT_API_TOKEN instead of logging in" },
  ];
}

/** `✓ removed` value in logout. */
export function removedFromValue(store: StoreKind | undefined, system: string = process.platform): string {
  if (store === "keychain") return `the key from the ${keychainLabel(system)}`;
  if (store === "file") return "the key from the plain file";
  return "the key from this machine";
}

/** The one-time migration opening line: `… moving saved logins into the macOS keychain (one time)`. */
export function migrationMoveLine(store: StoreKind | "mixed", system: string = process.platform): string {
  const target = store === "keychain" ? keychainLabel(system) : "plain file";
  return `… moving saved logins into the ${target} (one time)`;
}
