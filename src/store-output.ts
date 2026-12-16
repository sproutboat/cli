/** Wording for where a key lives: keychain, plain-file fallback, migration and logout removal. */
import type { StoreKind } from "./credentials";
import { KEYCHAIN_SERVICE, keychainLabel } from "./keychain";
import { painter } from "./style";

export type StoreLine = { stream: "out" | "err"; text: string };

/** `✓ saved` value after a login: `macOS keychain: sproutboat-cli / host/team` or `plain file`. */
export function savedStoreValue(store: StoreKind, item: string, system: string = process.platform): string {
  return store === "keychain" ? `${keychainLabel(system)}: ${KEYCHAIN_SERVICE} / ${item}` : "plain file";
}

/** The `store` value in `whoami`: one team names its item; several teams share the label; the plain file names its path. */
export function storeLineValue(
  stores: readonly { slug?: string; store: StoreKind; item?: string }[],
  keyPath: string,
  system: string = process.platform,
): string {
  if (stores.length === 0) return "";
  const allKeychain = stores.every((entry) => entry.store === "keychain");
  if (allKeychain) {
    const single = stores.length === 1 ? stores[0]! : undefined;
    return single?.item
      ? `${keychainLabel(system)} (item ${KEYCHAIN_SERVICE} / ${single.item})`
      : keychainLabel(system);
  }
  const allFile = stores.every((entry) => entry.store === "file");
  if (allFile) return `plain file at ${keyPath}`;
  return stores
    .map((entry) => {
      const label = entry.store === "keychain" ? keychainLabel(system) : `plain file at ${keyPath}`;
      return `${entry.slug ?? "default"}: ${label}`;
    })
    .join("; ");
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
