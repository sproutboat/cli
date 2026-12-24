/** OS keychain access through Bun.secrets, behind a small seam so tests never touch the machine's real keychain. */
import type { Failure } from "./failure";

export const KEYCHAIN_SERVICE = "sproutboat-cli";

export type Keychain = {
  get(name: string): Promise<string | null | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
};

/**
 * SPROUTBOAT_AUTH_USE_KEYRING: `true` makes the keychain the only store (no plain-file fallback), `false` makes the plain file the
 * store, with no warning. Unset, empty or any other value is no override. Read from the environment on every call, never cached.
 */
export function keyringPreferenceFromEnv(env: Record<string, string | undefined> = process.env): boolean | undefined {
  const value = env.SPROUTBOAT_AUTH_USE_KEYRING?.trim().toLowerCase();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

/** `true` when the user (or a test) asked for the plain-file store instead of the keychain. */
export function insecureStorageFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.SPROUTBOAT_INSECURE_STORAGE;
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/** A headless Linux box can leave Bun.secrets waiting on a secret-service prompt or timeout; bound every call so the file fallback happens. */
export function keychainTimeoutMs(system: string = process.platform): number {
  return system === "linux" ? 5_000 : 60_000;
}

/** Keychain calls that timed out and have not ended since. Bun cannot cancel one, and while it waits the process cannot end. */
let waiting = 0;

function withTimeout<T>(operation: () => Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      waiting += 1;
      reject(new Error("the OS keychain did not answer in time"));
    }, ms);
    let pending: Promise<T>;
    try {
      pending = operation();
    } catch (error) {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error("the OS keychain failed"));
      return;
    }
    const settle = () => {
      clearTimeout(timer);
      if (timedOut) waiting -= 1;
    };
    pending.then(
      (value) => {
        settle();
        resolve(value);
      },
      (error: Error) => {
        settle();
        reject(error);
      },
    );
  });
}

/**
 * For the end of a command: exit now if a keychain call is still waiting. On a Linux server gnome-keyring can ask for a
 * keyring password on a screen there is not, and `Bun.secrets.set` never answers; the key went to the file meanwhile.
 */
export function exitIfKeychainWaits(): void {
  if (waiting > 0) process.exit(Number(process.exitCode ?? 0));
}

function requireLinuxBus(): void {
  if (process.platform === "linux" && !Bun.env.DBUS_SESSION_BUS_ADDRESS)
    throw new Error("no D-Bus session bus is available");
}

export function bunKeychain(): Keychain {
  const timeout = keychainTimeoutMs();
  return {
    async get(name) {
      return await withTimeout(() => {
        requireLinuxBus();
        return Bun.secrets.get({ service: KEYCHAIN_SERVICE, name });
      }, timeout);
    },
    async set(name, value) {
      await withTimeout(() => {
        requireLinuxBus();
        return Bun.secrets.set({ service: KEYCHAIN_SERVICE, name, value });
      }, timeout);
    },
    async delete(name) {
      await withTimeout(() => {
        requireLinuxBus();
        return Bun.secrets.delete({ service: KEYCHAIN_SERVICE, name });
      }, timeout);
    },
  };
}

/** The metadata file can hold a key in plain text when the keychain is unavailable; every read and write says why. */
export class KeyStoreError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** SPROUTBOAT_AUTH_USE_KEYRING=true and the keychain did not take the key: a hard stop with the shared failure shape, never a fallback. */
export class KeyringRequiredError extends KeyStoreError {
  readonly failure: Failure;

  constructor(system: string = process.platform) {
    const failure: Failure = {
      what: `no ${keychainLabel(system)} is available here (SPROUTBOAT_AUTH_USE_KEYRING=true)`,
      why: "the key is never saved in plain text while the keychain is required",
      next: "unset SPROUTBOAT_AUTH_USE_KEYRING, or set it to false to use the plain file",
    };
    super(failure.what);
    this.failure = failure;
  }
}

/** `<endpoint host>/<team slug>`, the keychain item name for one team on one endpoint. */
export function secretItemName(apiUrl: string, slug?: string): string {
  let host: string;
  try {
    host = new URL(apiUrl).host;
  } catch {
    host = apiUrl;
  }
  return slug !== undefined && slug.length > 0 ? `${host}/${slug}` : host;
}

/** `macOS keychain`, `Linux secret service`, `Windows credential manager`, or a neutral fallback. */
export function keychainLabel(system: string = process.platform): string {
  if (system === "darwin") return "macOS keychain";
  if (system === "linux") return "Linux secret service";
  if (system === "win32") return "Windows credential manager";
  return "OS keychain";
}
