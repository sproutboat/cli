import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { isString, jsonObject } from "./json";
import {
  bunKeychain,
  insecureStorageFromEnv,
  KeyringRequiredError,
  KeyStoreError,
  keychainLabel,
  keyringPreferenceFromEnv,
  secretItemName,
  type Keychain,
} from "./keychain";
import type { Failure } from "./failure";

/** Only a Sproutboat Cloud has a kind. A profile stored by an older CLI for a self-hosted Community server has none: `logout` still forgets it. */
export type EndpointKind = "cloud";
export type StoreKind = "keychain" | "file";

export type StoredTeam = {
  /** Present when the login is in the metadata file or in an unmigrated legacy file; keychain teams keep only metadata here. */
  token?: string;
  id: string;
  name: string;
  role: string;
  keyId: string;
  keyName: string;
  created?: string;
  store?: StoreKind;
  /** True when --insecure-storage or its environment variable chose the plain file. */
  insecure?: boolean;
  /** Moved from an older CLI's files while its Cloud did not answer: checked, and cleared, the first time it is used. */
  unchecked?: boolean;
  /** Still in this older CLI file, not moved yet (shown by whoami; never written). */
  oldFile?: string;
};

export type TeamInput = StoredTeam & { token: string };

/** Public profile metadata: never carries a key value. */
export type Profile = {
  apiUrl: string;
  kind?: EndpointKind;
  team?: string;
  store?: StoreKind;
  insecure?: boolean;
  unchecked?: boolean;
  teams: Record<string, StoredTeam>;
};

type TeamRecord = StoredTeam;
export type ProfileRecord = {
  apiUrl: string;
  kind?: EndpointKind;
  team?: string;
  store?: StoreKind;
  token?: string;
  insecure?: boolean;
  unchecked?: boolean;
  teams: Record<string, TeamRecord>;
};
type StoreData = {
  activeProfile?: string;
  profiles: Record<string, ProfileRecord>;
  legacy: boolean;
  legacyFiles: string[];
};

export const DEFAULT_PROFILE = "default";
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
type JsonObject = { [key: string]: JsonValue };

function str(value: JsonValue | undefined): string | undefined {
  return isString(value) ? value : undefined;
}
function obj(value: JsonValue | undefined): JsonObject | undefined {
  return value === undefined ? undefined : jsonObject(value);
}

export function profileNameForUrl(apiUrl: string, taken: ReadonlySet<string>): string {
  let base: string;
  try {
    base = new URL(apiUrl).host;
  } catch {
    base = apiUrl;
  }
  base =
    base
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 60) || "endpoint";
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
  return name;
}

/** Where the profile metadata lives, mirroring Wrangler (xdg-app-paths): `SPROUTBOAT_CONFIG_DIR` or an absolute XDG_CONFIG_HOME first. */
export function configDirectory(): string {
  const configured = process.env.SPROUTBOAT_CONFIG_DIR || process.env.XDG_CONFIG_HOME;
  if (configured && isAbsolute(configured)) return resolve(configured, "sproutboat");
  if (platform() === "darwin") return resolve(home(), "Library", "Preferences", "sproutboat");
  return resolve(home(), ".config", "sproutboat");
}

/** The login store: metadata for every profile and team, in a file name no older CLI reads or writes. */
export const LOGIN_STORE_FILE = "logins.json";

function loginsPath(): string {
  return resolve(configDirectory(), LOGIN_STORE_FILE);
}

/** Old CLIs (0.77.1 and earlier) keep their login here. It is only read to migrate, never written. */
function credentialsPath(): string {
  return resolve(configDirectory(), "credentials.json");
}

/** Earlier versions kept the file in ~/.config/sproutboat on every platform. Read it when the new place has none. */
function legacyCredentialsPath(): string | undefined {
  if (process.env.SPROUTBOAT_CONFIG_DIR || process.env.XDG_CONFIG_HOME) return undefined;
  const legacy = resolve(home(), ".config", "sproutboat", "credentials.json");
  return legacy === credentialsPath() ? undefined : legacy;
}

/** Old CLIs keep profile names here (version 1), and builds from main kept the version 2 login store here. Read to migrate, never written. */
function profilesPath(): string {
  return resolve(configDirectory(), "profiles.json");
}

/** The names-only profiles.json that sat beside the old credentials.json in the old place; `undefined` when that place is not read. */
function legacyProfilesPath(): string | undefined {
  const legacy = legacyCredentialsPath();
  return legacy === undefined ? undefined : resolve(dirname(legacy), "profiles.json");
}

export function loginStoreFilePath(): string {
  return loginsPath();
}

/** $HOME when set (as Wrangler's xdg-app-paths does), else the account's home directory. */
function home(): string {
  return process.env.HOME || homedir();
}

// ---- Legacy (version 1 credentials.json + profiles.json) reading ----

type RawTeam = { token: string; id: string; name: string; role: string; keyId: string; keyName: string };
type RawCredential = { token: string; kind?: EndpointKind; team?: string; teams: Record<string, RawTeam> };
type RawProfile = RawCredential & { apiUrl: string };
type V1 = { activeApiUrl?: string; endpoints: Record<string, RawCredential> };
type ProfilesFile = {
  activeProfile?: string;
  profiles: Record<string, { endpoint: string; credential?: RawCredential }>;
};

function rawTeam(value: JsonValue | undefined): RawTeam | undefined {
  const input = obj(value);
  const token = str(input?.token);
  if (!input || token === undefined) return undefined;
  return {
    token,
    id: str(input.id) ?? "",
    name: str(input.name) ?? "",
    role: str(input.role) ?? "",
    keyId: str(input.keyId) ?? "",
    keyName: str(input.keyName) ?? "",
  };
}

function rawCredential(value: JsonValue | undefined): RawCredential | undefined {
  const input = obj(value);
  const token = str(input?.token);
  if (!input || token === undefined) return undefined;
  const teams: Record<string, RawTeam> = {};
  for (const [slug, teamValue] of Object.entries(obj(input.teams) ?? {})) {
    const team = rawTeam(teamValue);
    if (team) teams[slug] = team;
  }
  return {
    token,
    kind: input.kind === "cloud" ? input.kind : undefined,
    team: str(input.team),
    teams,
  };
}

function parseV1(input: JsonObject, rawProfiles: JsonObject): V1 | undefined {
  const endpoints: Record<string, RawCredential> = {};
  for (const [apiUrl, value] of Object.entries(rawProfiles)) {
    const credential = rawCredential(value);
    if (!credential) return undefined;
    endpoints[apiUrl] = credential;
  }
  return { activeApiUrl: str(input.activeApiUrl), endpoints };
}

function parseLegacyProfilesFile(text: string | undefined): ProfilesFile | undefined {
  if (text === undefined) return undefined;
  let input: JsonObject | undefined;
  try {
    input = obj(JSON.parse(text));
  } catch {
    return undefined;
  }
  const raw = obj(input?.profiles);
  if (!input || input.version !== 1 || !raw) return undefined;
  const profiles: ProfilesFile["profiles"] = {};
  for (const [name, value] of Object.entries(raw)) {
    const entry = obj(value);
    const endpoint = str(entry?.endpoint);
    if (!entry || endpoint === undefined) continue;
    profiles[name] = { endpoint, credential: rawCredential(entry.credential) };
  }
  return { activeProfile: str(input.activeProfile), profiles };
}

type LegacyCombined = { activeProfile?: string; profiles: Record<string, RawProfile> };

function combineLegacy(v1: V1, file: ProfilesFile | undefined): LegacyCombined {
  if (file === undefined || Object.keys(file.profiles).length === 0) {
    const profiles: Record<string, RawProfile> = {};
    const active: string | undefined = v1.activeApiUrl && v1.endpoints[v1.activeApiUrl] ? DEFAULT_PROFILE : undefined;
    if (active !== undefined && v1.activeApiUrl) {
      profiles[DEFAULT_PROFILE] = { apiUrl: v1.activeApiUrl, ...v1.endpoints[v1.activeApiUrl]! };
    }
    for (const [apiUrl, credential] of Object.entries(v1.endpoints)) {
      if (active !== undefined && apiUrl === v1.activeApiUrl) continue;
      const name = profileNameForUrl(apiUrl, new Set(Object.keys(profiles)));
      profiles[name] = { apiUrl, ...credential };
    }
    return { activeProfile: active, profiles };
  }
  const profiles: Record<string, RawProfile> = {};
  const holders: Record<string, string> = {};
  for (const [name, entry] of Object.entries(file.profiles)) {
    if (entry.credential) {
      profiles[name] = { apiUrl: entry.endpoint, ...entry.credential };
      continue;
    }
    const held = v1.endpoints[entry.endpoint];
    if (!held) continue;
    profiles[name] = { apiUrl: entry.endpoint, ...held };
    holders[entry.endpoint] ??= name;
  }
  for (const [apiUrl, credential] of Object.entries(v1.endpoints)) {
    if (holders[apiUrl] !== undefined) continue;
    const name = profileNameForUrl(apiUrl, new Set(Object.keys(profiles)));
    profiles[name] = { apiUrl, ...credential };
    holders[apiUrl] = name;
  }
  let activeProfile: string | undefined;
  if (v1.activeApiUrl !== undefined) {
    const named = file.activeProfile === undefined ? undefined : profiles[file.activeProfile];
    if (named && named.apiUrl === v1.activeApiUrl) activeProfile = file.activeProfile;
    else
      activeProfile =
        holders[v1.activeApiUrl] ?? Object.keys(profiles).find((name) => profiles[name]!.apiUrl === v1.activeApiUrl);
  }
  return { activeProfile, profiles };
}

function parsePreRelease(input: JsonObject, rawProfiles: JsonObject): LegacyCombined | undefined {
  const profiles: Record<string, RawProfile> = {};
  for (const [name, value] of Object.entries(rawProfiles)) {
    const entry = obj(value);
    const credential = rawCredential(entry);
    const apiUrl = str(entry?.apiUrl);
    if (!credential || apiUrl === undefined) return undefined;
    profiles[name] = { apiUrl, ...credential };
  }
  const active = str(input.activeProfile);
  return { activeProfile: active !== undefined && profiles[active] ? active : undefined, profiles };
}

type ParsedLegacy = { activeProfile?: string; profiles: Record<string, RawProfile> };

function parseLegacyCredentials(value: JsonValue, profilesText: string | undefined): ParsedLegacy | undefined {
  const input = obj(value);
  const rawProfiles = obj(input?.profiles);
  if (!input || !rawProfiles) return undefined;
  if (input.version === 1) {
    const v1 = parseV1(input, rawProfiles);
    return v1 && combineLegacy(v1, parseLegacyProfilesFile(profilesText));
  }
  if (input.version === 2) return parsePreRelease(input, rawProfiles);
  return undefined;
}

async function readFileOrMissing(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new Error("could not read local Sproutboat credentials");
  }
}

function legacyTeam(team: RawTeam): TeamRecord {
  return { ...team };
}

function legacyToStore(legacy: ParsedLegacy, files: string[]): StoreData {
  const profiles: Record<string, ProfileRecord> = {};
  for (const [name, raw] of Object.entries(legacy.profiles)) {
    const teams: Record<string, TeamRecord> = {};
    for (const [slug, team] of Object.entries(raw.teams)) teams[slug] = legacyTeam(team);
    const profile: ProfileRecord = { apiUrl: raw.apiUrl, kind: raw.kind, team: raw.team, teams };
    if (Object.keys(teams).length === 0) profile.token = raw.token;
    profiles[name] = profile;
  }
  return { activeProfile: legacy.activeProfile, profiles, legacy: true, legacyFiles: files };
}

// ---- Version 2 reading (logins.json, and profiles.json from builds of main) ----

function parseStoreKind(value: JsonValue | undefined): StoreKind | undefined {
  return value === "keychain" || value === "file" ? value : undefined;
}

function parseNewTeam(value: JsonValue | undefined): TeamRecord | undefined {
  const input = obj(value);
  if (!input) return undefined;
  const token = str(input.token);
  const store = parseStoreKind(input.store) ?? (token !== undefined ? "file" : "keychain");
  const team: TeamRecord = {
    id: str(input.id) ?? "",
    name: str(input.name) ?? "",
    role: str(input.role) ?? "",
    keyId: str(input.keyId) ?? "",
    keyName: str(input.keyName) ?? "",
    store,
  };
  const created = str(input.created);
  if (created !== undefined && created.length > 0) team.created = created;
  if (input.insecure === true) team.insecure = true;
  if (input.unchecked === true) team.unchecked = true;
  if (store === "file" && token !== undefined) team.token = token;
  return team;
}

function parseNewProfiles(input: JsonObject): StoreData | undefined {
  const raw = obj(input.profiles);
  if (!raw) return undefined;
  const profiles: Record<string, ProfileRecord> = {};
  for (const [name, value] of Object.entries(raw)) {
    const entry = obj(value);
    const endpoint = str(entry?.endpoint);
    if (!entry || endpoint === undefined) continue;
    const teams: Record<string, TeamRecord> = {};
    for (const [slug, teamValue] of Object.entries(obj(entry.teams) ?? {})) {
      const team = parseNewTeam(teamValue);
      if (team) teams[slug] = team;
    }
    const store = parseStoreKind(entry.store) ?? (Object.keys(teams).length === 0 ? "file" : undefined);
    const profile: ProfileRecord = {
      apiUrl: endpoint,
      kind: entry.kind === "cloud" ? "cloud" : undefined,
      team: str(entry.team),
      store,
      teams,
    };
    if (entry.insecure === true) profile.insecure = true;
    if (entry.unchecked === true) profile.unchecked = true;
    if (Object.keys(teams).length === 0) {
      const token = str(entry.token);
      if (token !== undefined) {
        profile.token = token;
        profile.store = parseStoreKind(entry.store) ?? "file";
      }
    }
    profiles[name] = profile;
  }
  const active = str(input.activeProfile);
  return {
    activeProfile: active !== undefined && profiles[active] ? active : undefined,
    profiles,
    legacy: false,
    legacyFiles: [],
  };
}

async function readLegacyStore(profilesText: string | undefined): Promise<StoreData | undefined> {
  let text = await readFileOrMissing(credentialsPath());
  const files: string[] = [];
  let namesPath = profilesPath();
  let namesText = profilesText;
  if (text !== undefined) files.push(credentialsPath());
  else {
    const legacy = legacyCredentialsPath();
    if (legacy !== undefined) {
      text = await readFileOrMissing(legacy);
      if (text !== undefined) {
        files.push(legacy);
        // The old place keeps its own names-only profiles.json beside credentials.json: read it, and clean it up with the rest.
        const legacyNames = legacyProfilesPath();
        if (legacyNames !== undefined && namesText === undefined) {
          namesPath = legacyNames;
          namesText = await readFileOrMissing(legacyNames);
        }
      }
    }
  }
  if (text === undefined) return undefined;
  let parsed: ParsedLegacy | undefined;
  try {
    parsed = parseLegacyCredentials(JSON.parse(text), namesText);
  } catch {
    // Not a known old format: leave the file alone, it is not ours to read or remove.
    return undefined;
  }
  if (!parsed) return undefined;
  // Only a file that parses as the old version 1 names file is ever listed for removal.
  if (namesText !== undefined && parseLegacyProfilesFile(namesText) !== undefined) files.push(namesPath);
  return legacyToStore(parsed, files);
}

/** The version 2 store that builds from main kept in profiles.json, before it moved to its own file name. */
function readPreviousStore(profilesText: string | undefined): StoreData | undefined {
  if (profilesText === undefined) return undefined;
  try {
    const parsed = obj(JSON.parse(profilesText));
    return parsed?.version === 2 ? parseNewProfiles(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function pendingKeys(data: StoreData): boolean {
  return Object.values(data.profiles).some((profile) => {
    const teams = Object.values(profile.teams);
    if (teams.length === 0) return profile.token !== undefined && profile.store === undefined;
    return teams.some((team) => team.store === undefined);
  });
}

/** Folds the old-format logins into the version 2 ones: the version 2 entry wins when both hold the same profile and team. */
function foldLegacy(previous: StoreData, legacy: StoreData): StoreData {
  const profiles: Record<string, ProfileRecord> = {};
  for (const [name, profile] of Object.entries(previous.profiles))
    profiles[name] = { ...profile, teams: { ...profile.teams } };
  for (const [name, old] of Object.entries(legacy.profiles)) {
    const held = profiles[name];
    if (held === undefined) {
      profiles[name] = old;
    } else if (sameUrl(held.apiUrl, old.apiUrl)) {
      for (const [slug, team] of Object.entries(old.teams)) held.teams[slug] ??= team;
    } else {
      profiles[profileNameForUrl(old.apiUrl, new Set(Object.keys(profiles)))] = old;
    }
  }
  const active = previous.activeProfile ?? legacy.activeProfile;
  return {
    activeProfile: active !== undefined && profiles[active] ? active : undefined,
    profiles,
    legacy: true,
    legacyFiles: [...legacy.legacyFiles, profilesPath()],
  };
}

/** logins.json is there but cannot be read: every command stops with this, and none writes over the file. */
export class LoginStoreError extends Error {
  readonly failure: Failure;

  constructor(path: string) {
    const failure: Failure = {
      what: `${path} is not a login file this CLI can read`,
      why: "it is damaged or was written by another version; it holds the saved logins and may hold keys saved as plain text",
      next: `move it aside and log in again: mv "${path}" "${path}.bad" && sproutboat login`,
    };
    super(failure.what);
    this.name = "LoginStoreError";
    this.failure = failure;
  }
}

async function readStore(): Promise<StoreData> {
  const path = loginsPath();
  let loginsText: string | undefined;
  try {
    loginsText = await readFileOrMissing(path);
  } catch {
    // No permission, or a directory: the same way out as a damaged file.
    throw new LoginStoreError(path);
  }
  if (loginsText !== undefined) {
    // Once logins.json exists it is the only store: credentials.json and profiles.json belong to an older CLI.
    let parsed: JsonObject | undefined;
    try {
      parsed = obj(JSON.parse(loginsText));
    } catch {
      throw new LoginStoreError(path);
    }
    const store = parsed?.version === 2 ? parseNewProfiles(parsed) : undefined;
    if (store) return store;
    throw new LoginStoreError(path);
  }
  const profilesText = await readFileOrMissing(profilesPath());
  const previous = readPreviousStore(profilesText);
  const legacy = await readLegacyStore(profilesText);
  if (previous !== undefined && legacy !== undefined && pendingKeys(legacy)) return foldLegacy(previous, legacy);
  if (previous !== undefined) return await adoptPreviousStore(previous);
  return legacy ?? { profiles: {}, legacy: false, legacyFiles: [] };
}

/** Moves the version 2 store from profiles.json to logins.json, once; an older CLI would replace it on its next login. */
async function adoptPreviousStore(previous: StoreData): Promise<StoreData> {
  previous.legacyFiles = [profilesPath()];
  try {
    await writeNewStore(previous);
  } catch {
    // Keep serving the data; the next write moves the file again.
  }
  return previous;
}

function publicTeam(team: TeamRecord, oldFile?: string): StoredTeam {
  const out: StoredTeam = {
    id: team.id,
    name: team.name,
    role: team.role,
    keyId: team.keyId,
    keyName: team.keyName,
    store: team.store ?? "file",
  };
  if (team.created !== undefined) out.created = team.created;
  if (team.insecure === true) out.insecure = true;
  if (team.unchecked === true) out.unchecked = true;
  if (team.store === undefined && oldFile !== undefined) out.oldFile = oldFile;
  return out;
}

function publicProfile(profile: ProfileRecord, oldFile?: string): Profile {
  const teams: Record<string, StoredTeam> = {};
  for (const [slug, team] of Object.entries(profile.teams)) teams[slug] = publicTeam(team, oldFile);
  const out: Profile = { apiUrl: profile.apiUrl, kind: profile.kind, team: profile.team, teams };
  const stores = new Set(Object.values(teams).map((team) => team.store));
  if (stores.size === 1) out.store = [...stores][0];
  else if (stores.size === 0) out.store = profile.store ?? (profile.token !== undefined ? "file" : undefined);
  if (profile.insecure === true) out.insecure = true;
  if (profile.unchecked === true) out.unchecked = true;
  return out;
}

/** The older CLI file that still holds a key not moved yet: only ever a file that was read in this run. */
function oldKeyFile(data: StoreData): string | undefined {
  return data.legacy ? data.legacyFiles[0] : undefined;
}

function uniformProfileStore(profile: ProfileRecord): StoreKind | undefined {
  const values = Object.values(profile.teams).map((team) => team.store ?? profile.store ?? "keychain");
  if (values.length === 0) return profile.store;
  return values.every((value) => value === values[0]) ? values[0] : undefined;
}

// ---- Login store writing (logins.json is the only file this CLI writes) ----

async function writeAtomic(directory: string, path: string, text: string): Promise<void> {
  const temporary = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
    await chmod(path, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

type JsonTeam = {
  id: string;
  name: string;
  role: string;
  keyId: string;
  keyName: string;
  store: StoreKind;
  created?: string;
  insecure?: boolean;
  unchecked?: boolean;
  token?: string;
};

type JsonProfile = {
  endpoint: string;
  kind?: EndpointKind;
  team?: string;
  store: StoreKind;
  insecure?: boolean;
  unchecked?: boolean;
  token?: string;
  teams: Record<string, JsonTeam>;
};

function serializeTeam(team: TeamRecord): JsonTeam {
  const store = team.store ?? "keychain";
  const out: JsonTeam = {
    id: team.id,
    name: team.name,
    role: team.role,
    keyId: team.keyId,
    keyName: team.keyName,
    store,
  };
  if (team.created !== undefined && team.created.length > 0) out.created = team.created;
  if (team.insecure === true) out.insecure = true;
  if (team.unchecked === true) out.unchecked = true;
  if (store === "file" && team.token !== undefined) out.token = team.token;
  return out;
}

function serializeProfile(profile: ProfileRecord): JsonProfile {
  const teams: Record<string, JsonTeam> = {};
  for (const [slug, team] of Object.entries(profile.teams)) teams[slug] = serializeTeam(team);
  const store = uniformProfileStore(profile) ?? profile.store ?? "keychain";
  const out: JsonProfile = { endpoint: profile.apiUrl, store, teams };
  if (profile.kind !== undefined) out.kind = profile.kind;
  if (profile.team !== undefined) out.team = profile.team;
  if (profile.insecure === true) out.insecure = true;
  if (Object.keys(teams).length === 0 && profile.unchecked === true) out.unchecked = true;
  if (Object.keys(teams).length === 0 && store === "file" && profile.token !== undefined) out.token = profile.token;
  return out;
}

async function writeNewStore(data: StoreData): Promise<void> {
  const directory = configDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const profiles: Record<string, JsonProfile> = {};
  for (const [name, profile] of Object.entries(data.profiles)) profiles[name] = serializeProfile(profile);
  const file = { version: 2, activeProfile: data.activeProfile, profiles };
  await writeAtomic(directory, loginsPath(), `${JSON.stringify(file, null, 2)}\n`);
  for (const path of new Set(data.legacyFiles)) await rm(path, { force: true });
  data.legacy = false;
  data.legacyFiles = [];
}

// ---- Token storage ----

export type StoreOptions = { insecure?: boolean; keychain?: Keychain };

/**
 * Where a key is saved: `file` and `keyring` are explicit choices, `default` is the keychain with the plain file as the fallback.
 * Precedence: SPROUTBOAT_AUTH_USE_KEYRING (read on every call) over this call's choice (`login --insecure-storage`,
 * SPROUTBOAT_INSECURE_STORAGE) over the choice already saved with the team (`insecure: true`) over the default.
 */
export type StorageChoice = "file" | "keyring" | "default";

export function storageChoice(options: StoreOptions, saved?: { insecure?: boolean }): StorageChoice {
  const preferred = keyringPreferenceFromEnv();
  if (preferred !== undefined) return preferred ? "keyring" : "file";
  if (options.insecure === true || insecureStorageFromEnv()) return "file";
  if (saved?.insecure === true) return "file";
  return "default";
}

/** With SPROUTBOAT_AUTH_USE_KEYRING=true, stop before any network step when the keychain does not answer: a login would approve a key it cannot keep. */
export async function requireKeyringIfAsked(options: StoreOptions = {}): Promise<void> {
  if (storageChoice(options) !== "keyring") return;
  try {
    await (options.keychain ?? bunKeychain()).get(secretItemName("sproutboat.invalid"));
  } catch {
    throw new KeyringRequiredError();
  }
}

async function putSecret(
  apiUrl: string,
  slug: string | undefined,
  token: string,
  options: StoreOptions,
  saved?: { insecure?: boolean },
): Promise<{ store: StoreKind; fallback: boolean; forced: boolean }> {
  const choice = storageChoice(options, saved);
  if (choice === "file") return { store: "file", fallback: false, forced: true };
  const keychain = options.keychain ?? bunKeychain();
  try {
    await keychain.set(secretItemName(apiUrl, slug), token);
    return { store: "keychain", fallback: false, forced: false };
  } catch {
    if (choice === "keyring") throw new KeyringRequiredError();
    return { store: "file", fallback: true, forced: false };
  }
}

async function deleteSecret(apiUrl: string, slug: string | undefined, options: StoreOptions): Promise<void> {
  const keychain = options.keychain ?? bunKeychain();
  try {
    await keychain.delete(secretItemName(apiUrl, slug));
  } catch {
    // The keychain is unavailable or already lacks the item; the metadata still goes.
  }
}

async function readSecret(
  apiUrl: string,
  slug: string | undefined,
  options: StoreOptions,
): Promise<string | undefined> {
  const keychain = options.keychain ?? bunKeychain();
  try {
    const value = await keychain.get(secretItemName(apiUrl, slug));
    return value !== null && value !== undefined && value.length > 0 ? value : undefined;
  } catch {
    throw new KeyStoreError(
      `could not read the key from the ${keychainLabel()}; run \`sproutboat login${slug ? ` --account ${slug}` : ""}\` to save it again`,
    );
  }
}

async function tokenForTeam(apiUrl: string, slug: string, team: TeamRecord, options: StoreOptions): Promise<string> {
  if (team.store === "file") {
    if (team.token !== undefined) return team.token;
    throw new KeyStoreError(
      `the key for team ${slug} is missing from ${loginsPath()}; run \`sproutboat login --account ${slug}\` to save it again`,
    );
  }
  if (team.store === undefined && team.token !== undefined) return team.token;
  const token = await readSecret(apiUrl, slug, options);
  if (token === undefined)
    throw new KeyStoreError(
      `the key for team ${slug} was not found in the ${keychainLabel()}; run \`sproutboat login --account ${slug}\` to save it again`,
    );
  return token;
}

async function tokenForProfile(apiUrl: string, profile: ProfileRecord, options: StoreOptions): Promise<string> {
  if (profile.store === "file" || profile.store === undefined) {
    if (profile.token !== undefined) return profile.token;
  }
  const token = await readSecret(apiUrl, undefined, options);
  if (token === undefined)
    throw new KeyStoreError(
      `the saved key was not found in the ${keychainLabel()}; run \`sproutboat login\` to save it again`,
    );
  return token;
}

async function materializeLegacy(
  data: StoreData,
  options: StoreOptions,
): Promise<{ fallback: boolean; forced: boolean }> {
  let fallback = false;
  let forced = false;
  for (const profile of Object.values(data.profiles)) {
    if (Object.keys(profile.teams).length === 0 && profile.token !== undefined && profile.store === undefined) {
      const put = await putSecret(profile.apiUrl, undefined, profile.token, options);
      fallback ||= put.fallback;
      forced ||= put.forced;
      profile.store = put.store;
      profile.unchecked = true;
      if (put.store === "keychain") delete profile.token;
    }
    for (const [slug, team] of Object.entries(profile.teams)) {
      if (team.store !== undefined) continue;
      const token = team.token ?? "";
      const put = await putSecret(profile.apiUrl, slug, token, options);
      fallback ||= put.fallback;
      forced ||= put.forced;
      team.store = put.store;
      team.unchecked = true;
      if (put.store === "keychain") delete team.token;
    }
    profile.store = uniformProfileStore(profile) ?? profile.store;
  }
  return { fallback, forced };
}

/** Before any write: keys an older CLI saved are moved first, unchecked, so writing logins.json never loses one. */
async function moveLegacyFirst(data: StoreData, options: StoreOptions): Promise<void> {
  if (data.legacy) await materializeLegacy(data, options);
}

// ---- Profile lookup ----

let selected: string | undefined;

export function selectProfile(name: string | undefined): void {
  selected = name;
}

const sameUrl = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

function findProfile(data: StoreData, apiUrl: string): { name: string; profile: ProfileRecord } | undefined {
  if (selected !== undefined) {
    const profile = data.profiles[selected];
    return profile && sameUrl(profile.apiUrl, apiUrl) ? { name: selected, profile } : undefined;
  }
  const active = data.activeProfile;
  if (active !== undefined && data.profiles[active] && sameUrl(data.profiles[active].apiUrl, apiUrl))
    return { name: active, profile: data.profiles[active] };
  const found = Object.entries(data.profiles).find(([, profile]) => sameUrl(profile.apiUrl, apiUrl));
  return found ? { name: found[0], profile: found[1] } : undefined;
}

function writeTarget(data: StoreData, apiUrl: string): string {
  if (selected !== undefined) {
    const existing = data.profiles[selected];
    if (existing && !sameUrl(existing.apiUrl, apiUrl))
      throw new Error(
        `the profile "${selected}" is for ${existing.apiUrl}, not ${apiUrl}; log out of it first, or use another profile name`,
      );
    return selected;
  }
  const found = findProfile(data, apiUrl);
  if (found) return found.name;
  const names = Object.keys(data.profiles);
  return names.length === 0 ? DEFAULT_PROFILE : profileNameForUrl(apiUrl, new Set(names));
}

/** The first profile ever saved is the active one; a later login keeps it, and so does a failed one (#204). */
function activateIfNone(data: StoreData, name: string): void {
  if (data.activeProfile === undefined || !data.profiles[data.activeProfile]) data.activeProfile = name;
}

function activeUrl(data: StoreData): string | undefined {
  return data.activeProfile === undefined ? undefined : data.profiles[data.activeProfile]?.apiUrl;
}

function today(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

// ---- Public API ----

export type ProfileSummary = { name: string; active: boolean; profile: Profile };

export async function listProfiles(): Promise<ProfileSummary[]> {
  const data = await readStore();
  return Object.entries(data.profiles).map(([name, profile]) => ({
    name,
    active: name === data.activeProfile,
    profile: publicProfile(profile, oldKeyFile(data)),
  }));
}

export async function getProfile(name: string): Promise<Profile | undefined> {
  const data = await readStore();
  const profile = data.profiles[name];
  return profile === undefined ? undefined : publicProfile(profile, oldKeyFile(data));
}

export async function activeProfileName(): Promise<string | undefined> {
  return (await readStore()).activeProfile;
}

export async function activeApiUrl(): Promise<string | undefined> {
  return activeUrl(await readStore());
}

export async function useProfile(name: string, options: StoreOptions = {}): Promise<boolean> {
  const data = await readStore();
  if (!data.profiles[name]) return false;
  await moveLegacyFirst(data, options);
  data.activeProfile = name;
  await writeNewStore(data);
  return true;
}

export async function setDefaultTeam(
  profileName: string,
  slug: string,
  options: StoreOptions = {},
): Promise<"ok" | "no-profile" | "no-team"> {
  const data = await readStore();
  const profile = data.profiles[profileName];
  if (!profile) return "no-profile";
  if (!profile.teams[slug]) return "no-team";
  await moveLegacyFirst(data, options);
  profile.team = slug;
  await writeNewStore(data);
  return "ok";
}

export async function savedProfileName(apiUrl: string): Promise<string | undefined> {
  return findProfile(await readStore(), apiUrl)?.name;
}

export async function savedProfile(apiUrl: string): Promise<Profile | undefined> {
  const data = await readStore();
  const found = findProfile(data, apiUrl);
  return found === undefined ? undefined : publicProfile(found.profile, oldKeyFile(data));
}

/** Keys moved unchecked answered the Cloud: ordinary logins from now on. No `slugs` means the login with no team. One write for all. */
export async function markChecked(apiUrl: string, slugs?: readonly string[]): Promise<void> {
  const data = await readStore();
  if (data.legacy) return;
  const found = findProfile(data, apiUrl);
  if (!found) return;
  const holders = slugs === undefined ? [found.profile] : slugs.map((slug) => found.profile.teams[slug]);
  let changed = false;
  for (const holder of holders) {
    if (holder?.unchecked !== true) continue;
    delete holder.unchecked;
    changed = true;
  }
  if (changed) await writeNewStore(data);
}

export async function storedTeamToken(
  apiUrl: string,
  slug: string,
  options: StoreOptions = {},
): Promise<string | undefined> {
  const found = findProfile(await readStore(), apiUrl);
  const team = found?.profile.teams[slug];
  if (!found || !team) return undefined;
  return await tokenForTeam(apiUrl, slug, team, options);
}

export async function storedProfileToken(apiUrl: string, options: StoreOptions = {}): Promise<string | undefined> {
  const found = findProfile(await readStore(), apiUrl);
  if (!found) return undefined;
  return await tokenForProfile(apiUrl, found.profile, options);
}

export async function storedToken(
  apiUrl: string,
  team?: string,
  options: StoreOptions = {},
): Promise<string | undefined> {
  const found = findProfile(await readStore(), apiUrl);
  if (!found) return undefined;
  const slugs = Object.keys(found.profile.teams);
  const slug = team ?? found.profile.team ?? slugs[0];
  if (slug !== undefined && found.profile.teams[slug])
    return await tokenForTeam(apiUrl, slug, found.profile.teams[slug]!, options);
  if (team !== undefined) return undefined;
  return await tokenForProfile(apiUrl, found.profile, options);
}

export async function savedToken(
  apiUrl: string,
  team?: string,
  options: StoreOptions = {},
): Promise<string | undefined> {
  return await storedToken(apiUrl, team, options);
}

export type SavedLogin = {
  profile: Profile;
  teams: { slug: string; team: StoredTeam; token: string }[];
  token?: string;
};

export async function savedLogin(apiUrl: string, options: StoreOptions = {}): Promise<SavedLogin | undefined> {
  const found = findProfile(await readStore(), apiUrl);
  if (!found) return undefined;
  const teams: SavedLogin["teams"] = [];
  for (const [slug, team] of Object.entries(found.profile.teams)) {
    const token = await tokenForTeam(apiUrl, slug, team, options);
    teams.push({ slug, team: publicTeam(team), token });
  }
  const login: SavedLogin = {
    profile: publicProfile(found.profile),
    teams,
  };
  if (teams.length === 0) login.token = await tokenForProfile(apiUrl, found.profile, options);
  return login;
}

export type SaveResult = {
  activeApiUrl: string;
  profile: string;
  activeProfile: string;
  store: StoreKind;
  item: string;
  keyPath: string;
  fallback: boolean;
  forced: boolean;
};

function saved(
  data: StoreData,
  profile: string,
  put: { store: StoreKind; fallback: boolean; forced: boolean },
  item: string,
): SaveResult {
  const activeProfile = data.activeProfile!;
  return {
    activeApiUrl: data.profiles[activeProfile]!.apiUrl,
    profile,
    activeProfile,
    store: put.store,
    item,
    keyPath: loginsPath(),
    fallback: put.fallback,
    forced: put.forced,
  };
}

export async function saveToken(
  apiUrl: string,
  token: string,
  kind?: EndpointKind,
  options: StoreOptions = {},
): Promise<SaveResult> {
  const data = await readStore();
  let fallback = false;
  let forced = false;
  if (data.legacy) {
    const materialized = await materializeLegacy(data, options);
    fallback ||= materialized.fallback;
    forced ||= materialized.forced;
  }
  const name = writeTarget(data, apiUrl);
  const put = await putSecret(apiUrl, undefined, token, options, data.profiles[name]);
  const profile: ProfileRecord = {
    apiUrl,
    kind: kind ?? data.profiles[name]?.kind,
    store: put.store,
    teams: {},
  };
  if (put.store === "file") profile.token = token;
  if (put.store === "file" && put.forced) profile.insecure = true;
  data.profiles[name] = profile;
  activateIfNone(data, name);
  await writeNewStore(data);
  return saved(
    data,
    name,
    { store: put.store, fallback: fallback || put.fallback, forced: forced || put.forced },
    secretItemName(apiUrl),
  );
}

export async function saveTeam(
  apiUrl: string,
  slug: string,
  team: TeamInput,
  options: StoreOptions = {},
): Promise<SaveResult> {
  const data = await readStore();
  let fallback = false;
  let forced = false;
  if (data.legacy) {
    const materialized = await materializeLegacy(data, options);
    fallback ||= materialized.fallback;
    forced ||= materialized.forced;
  }
  const name = writeTarget(data, apiUrl);
  const previous = data.profiles[name];
  const teams: Record<string, TeamRecord> = previous ? { ...previous.teams } : {};
  const put = await putSecret(apiUrl, slug, team.token, options, {
    insecure: previous?.teams[slug]?.insecure === true || previous?.insecure === true,
  });
  const record: TeamRecord = {
    id: team.id,
    name: team.name,
    role: team.role,
    keyId: team.keyId,
    keyName: team.keyName,
    created: team.created ?? previous?.teams[slug]?.created ?? today(),
    store: put.store,
  };
  if (put.store === "file") record.token = team.token;
  if (put.store === "file" && put.forced) record.insecure = true;
  teams[slug] = record;
  data.profiles[name] = { apiUrl, kind: "cloud", team: slug, store: put.store, teams };
  activateIfNone(data, name);
  await writeNewStore(data);
  return saved(
    data,
    name,
    { store: put.store, fallback: fallback || put.fallback, forced: forced || put.forced },
    secretItemName(apiUrl, slug),
  );
}

/** #79 `logout`: drop one team's key (or the whole profile with no team), its keychain item, and its metadata. */
export async function forgetToken(
  apiUrl: string,
  team?: string,
  options: StoreOptions = {},
): Promise<{ removed: boolean; activeApiUrl?: string; remaining: string[] }> {
  const data = await readStore();
  const found = findProfile(data, apiUrl);
  const urlNow = () => activeUrl(data);
  if (!found) return { removed: false, remaining: [] };
  const { name, profile } = found;
  if (team !== undefined && !profile.teams[team]) return { removed: false, remaining: Object.keys(profile.teams) };
  await moveLegacyFirst(data, options);
  let remaining: string[] = [];
  if (team !== undefined) {
    const removed = profile.teams[team]!;
    if (removed.store === "keychain") await deleteSecret(apiUrl, team, options);
    delete profile.teams[team];
    remaining = Object.keys(profile.teams);
    if (remaining.length > 0) {
      const next = profile.team === team || profile.team === undefined ? remaining[0]! : profile.team;
      profile.team = next;
      profile.store = uniformProfileStore(profile) ?? profile.store;
      await writeNewStore(data);
      return { removed: true, activeApiUrl: urlNow(), remaining };
    }
  } else {
    for (const [slug, entry] of Object.entries(profile.teams)) {
      if (entry.store === "keychain") await deleteSecret(apiUrl, slug, options);
    }
    if (Object.keys(profile.teams).length === 0 && profile.store === "keychain")
      await deleteSecret(apiUrl, undefined, options);
    remaining = [];
  }
  delete data.profiles[name];
  if (data.activeProfile === name) data.activeProfile = undefined;
  await writeNewStore(data);
  return { removed: true, activeApiUrl: urlNow(), remaining: [] };
}

// ---- Legacy migration ----

export type MigrationTeam = { slug: string; team: StoredTeam; token: string };
export type MigrationProfile = {
  name: string;
  apiUrl: string;
  kind?: EndpointKind;
  team?: string;
  teams: MigrationTeam[];
  teamless?: { token: string; meta: StoredTeam; unchecked?: boolean };
};
export type MigrationState = {
  activeProfile?: string;
  profiles: MigrationProfile[];
  sourceFiles: string[];
  /** Logins already in the version 2 shape (profiles.json from a main build): kept as they are, the old keys are added to them. */
  kept: Record<string, ProfileRecord>;
};
export type MigrationResult = {
  fallback: boolean;
  forced: boolean;
  keyPath: string;
  entries: { profile: string; slug?: string; store: StoreKind }[];
};

/** The old files' logins, only while they are still unmigrated; `undefined` when the new store is already in use. */
export async function readMigrationState(): Promise<MigrationState | undefined> {
  const data = await readStore();
  if (!data.legacy) return undefined;
  const profiles: MigrationProfile[] = [];
  const kept: Record<string, ProfileRecord> = {};
  for (const [name, profile] of Object.entries(data.profiles)) {
    const teams: MigrationTeam[] = [];
    const keptTeams: Record<string, TeamRecord> = {};
    for (const [slug, team] of Object.entries(profile.teams)) {
      if (team.store !== undefined) keptTeams[slug] = team;
      else if (team.token !== undefined)
        teams.push({ slug, team: { ...publicTeam(team), store: team.store }, token: team.token });
    }
    const entry: MigrationProfile = { name, apiUrl: profile.apiUrl, kind: profile.kind, team: profile.team, teams };
    const teamless = Object.keys(profile.teams).length === 0;
    if (teamless && profile.token !== undefined && profile.store === undefined) {
      entry.teamless = { token: profile.token, meta: { id: "", name: "", role: "", keyId: "", keyName: "" } };
    }
    if (teams.length > 0 || entry.teamless) profiles.push(entry);
    if (Object.keys(keptTeams).length > 0 || (teamless && profile.store !== undefined)) {
      kept[name] = { ...profile, teams: keptTeams };
    }
  }
  if (profiles.length === 0) return undefined;
  return { activeProfile: data.activeProfile, profiles, sourceFiles: data.legacyFiles, kept };
}

/** Moves validated keys into the keychain (or the plain file) and writes the one metadata file. */
export async function applyMigration(state: MigrationState, options: StoreOptions = {}): Promise<MigrationResult> {
  let fallback = false;
  let forced = false;
  forced = storageChoice(options) === "file";
  let keychainWorks = !forced;
  const entries: MigrationResult["entries"] = [];
  const profiles: Record<string, ProfileRecord> = {};
  for (const [name, record] of Object.entries(state.kept)) profiles[name] = { ...record, teams: { ...record.teams } };
  const put = async (apiUrl: string, slug: string | undefined, token: string) => {
    if (forced) return { store: "file" as const, fallback: false };
    if (keychainWorks) {
      const result = await putSecret(apiUrl, slug, token, options);
      if (result.fallback) {
        keychainWorks = false;
        fallback = true;
      }
      return { store: result.store, fallback: result.fallback };
    }
    return { store: "file" as const, fallback: true };
  };
  for (const profile of state.profiles) {
    const teams: Record<string, TeamRecord> = {};
    Object.assign(teams, profiles[profile.name]?.teams);
    for (const entry of profile.teams) {
      const stored = await put(profile.apiUrl, entry.slug, entry.token);
      const team: TeamRecord = {
        id: entry.team.id,
        name: entry.team.name,
        role: entry.team.role,
        keyId: entry.team.keyId,
        keyName: entry.team.keyName,
        created: entry.team.created,
        store: stored.store,
      };
      if (entry.team.unchecked === true) team.unchecked = true;
      if (stored.store === "file") team.token = entry.token;
      teams[entry.slug] = team;
      entries.push({ profile: profile.name, slug: entry.slug, store: stored.store });
    }
    const record: ProfileRecord = {
      apiUrl: profile.apiUrl,
      kind: profile.kind,
      team: profiles[profile.name]?.team ?? profile.team,
      teams,
    };
    if (Object.keys(teams).length === 0 && profile.teamless) {
      const stored = await put(profile.apiUrl, undefined, profile.teamless.token);
      record.store = stored.store;
      if (profile.teamless.unchecked === true) record.unchecked = true;
      if (stored.store === "file") record.token = profile.teamless.token;
      entries.push({ profile: profile.name, store: stored.store });
    } else {
      record.store = uniformProfileStore(record) ?? record.store;
    }
    if (profiles[profile.name]?.insecure === true) record.insecure = true;
    if (record.team !== undefined && !teams[record.team]) delete record.team;
    profiles[profile.name] = record;
  }
  const activeProfile =
    state.activeProfile !== undefined && profiles[state.activeProfile] ? state.activeProfile : undefined;
  const data: StoreData = { activeProfile, profiles, legacy: false, legacyFiles: state.sourceFiles };
  await writeNewStore(data);
  return { fallback, forced, keyPath: loginsPath(), entries };
}
