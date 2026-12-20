/** Key names the CLI sends with a device login, and how old names are shown: `CLI on <host> (<4 chars>)`. */
const SUFFIX_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
/**
 * The Cloud names the key `CLI on <hostname>` and Better Auth refuses names over 32 UTF-16 code units (its default
 * `maximumNameLength`), so the hostname we send is at most 25: 18 for the host, then ` (` + 4 chars + `)`.
 */
export const KEY_NAME_MAX = 32;
const CLOUD_PREFIX = "CLI on ";
const HOST_MAX = KEY_NAME_MAX - CLOUD_PREFIX.length - " (xxxx)".length;
/** Matches this form, the dated `(<YYYY-MM-DD>, <4 chars>)` form of earlier builds, and nothing for the plain `CLI on <host>`. */
const UNIQUE_SUFFIX = /^CLI on .+ \((?:\d{4}-\d{2}-\d{2}, )?[a-z0-9]{4}\)$/;

export function randomSuffix(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += SUFFIX_CHARS[byte % SUFFIX_CHARS.length];
  return out;
}

/** The Cloud's own cleanup (control characters to spaces, whitespace collapsed, trimmed), so our length is its length. */
function oneLine(text: string): string {
  return text
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Cut to `max` UTF-16 code units without leaving half of a surrogate pair. */
export function cutCodeUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export function formatKeyHostname(hostname: string, suffix: string = randomSuffix()): string {
  const host = cutCodeUnits(oneLine(hostname), HOST_MAX).trimEnd() || "cli";
  return `${host} (${suffix})`;
}

/** New logins carry a suffix; an older key with the plain `CLI on <host>` name says which key it is by its id. */
export function displayKeyName(keyName: string, keyId: string): string {
  if (keyName.length === 0) return keyId;
  if (keyName.startsWith(CLOUD_PREFIX) && !UNIQUE_SUFFIX.test(keyName) && keyId.length >= 4)
    return `${keyName} (older key, id ends ${keyId.slice(-4)})`;
  return keyName;
}
