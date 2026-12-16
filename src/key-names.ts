/** Key names the CLI sends with a device login, and how old names are shown: `CLI on <host> (<YYYY-MM-DD>, <4 chars>)`. */
const SUFFIX_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const HOST_MAX = 38;
const UNIQUE_SUFFIX = /^CLI on .+ \(\d{4}-\d{2}-\d{2}, [a-z0-9]{4}\)$/;

export function localDate(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

export function randomSuffix(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += SUFFIX_CHARS[byte % SUFFIX_CHARS.length];
  return out;
}

export function formatKeyHostname(hostname: string, now: Date = new Date(), suffix: string = randomSuffix()): string {
  const host = hostname.slice(0, HOST_MAX) || "cli";
  return `${host} (${localDate(now)}, ${suffix})`;
}

/** New logins carry the date and suffix; an older key with the plain `CLI on <host>` name says which key it is by its id. */
export function displayKeyName(keyName: string, keyId: string): string {
  if (keyName.length === 0) return keyId;
  if (keyName.startsWith("CLI on ") && !UNIQUE_SUFFIX.test(keyName) && keyId.length >= 4)
    return `${keyName} (older key, id ends ${keyId.slice(-4)})`;
  return keyName;
}
