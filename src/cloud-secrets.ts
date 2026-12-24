/**
 * Secrets on the Sproutboat Cloud, Wrangler style: `secrets put/list/delete` act on the deployed app by name, and a
 * deploy never wipes them. The Cloud routes: GET /v1/apps/<app>/secrets, PUT and DELETE /v1/apps/<app>/secrets/<NAME>.
 */
import { BINDING_NAME } from "./config";
import { EnvFileError, parseDotenv } from "./env-file";
import { readFile } from "node:fs/promises";
import { CloudError, EndpointRedirectError, KeyRefusedError } from "./cloud";
import { makeCall, type CloudCredentials } from "./cloud-deploy";
import { messageFailure, type Failure } from "./failure";
import { isSafeInteger, isString, jsonObject, parseJsonValue, type JsonObject } from "./json";

export const SECRET_NAME_RE = BINDING_NAME;

type SecretAction = "list" | "write";
const PERMISSION = { list: "secret:list", write: "secret:write" } as const satisfies Record<SecretAction, string>;

const notDeployed = (project: string) =>
  `${project} is not deployed yet, so it has nowhere to keep secrets: run \`sproutboat deploy\` first, or pass them on the first deploy with --secrets-file <file>`;

export function secretsPermissionFailure(permission: string): Failure {
  return {
    what: `this key lacks the ${permission} permission`,
    why: "ask a team Owner or Admin, or use a key that has it",
    next: "sproutboat whoami",
  };
}

export function secretsNotDeployedFailure(project: string): Failure {
  return {
    what: `${project} is not deployed yet, so it has nowhere to keep secrets`,
    why: "to set them on the first deploy, pass --secrets-file <file>",
    next: "sproutboat deploy",
  };
}

export function secretNotFoundFailure(project: string, name: string): Failure {
  return { what: `${project} has no secret named ${name}`, next: "sproutboat secrets list" };
}

async function secretCall(
  credentials: CloudCredentials,
  project: string,
  action: SecretAction,
  c: { method: string; path: string; json?: object },
  missingSecret?: string,
) {
  const result = await makeCall(credentials)({ ...c, ok: [403, 404] });
  if (result.status === 403)
    throw new CloudError(
      `this key lacks the ${PERMISSION[action]} permission; ask a team Owner or Admin, or use a key that has it (see \`sproutboat whoami\` for this key's access)`,
      secretsPermissionFailure(PERMISSION[action]),
    );
  if (result.status === 404) {
    const error = result.body?.error;
    if (missingSecret !== undefined && isString(error) && error !== "no such app")
      throw new CloudError(
        `${project} has no secret named ${missingSecret}`,
        secretNotFoundFailure(project, missingSecret),
      );
    throw new CloudError(notDeployed(project), secretsNotDeployedFailure(project));
  }
  return result;
}

/**
 * The names a deploy binds besides the config's: what the app already stores. A new app has none, and a key without `secret:list` cannot see them
 * (the deploy goes on with the declared ones and says so), so neither stops a deploy.
 */
export async function storedSecretNames(
  credentials: CloudCredentials,
  project: string,
): Promise<{ names: string[]; warning?: string; exists?: boolean }> {
  try {
    const result = await makeCall(credentials)({ method: "GET", path: `/v1/apps/${project}/secrets`, ok: [403, 404] });
    if (result.status === 404) return { names: [], exists: false };
    if (result.status === 403)
      return {
        names: [],
        warning:
          "this key lacks secret:list, so stored secrets the config does not declare are not bound by this deploy; declare them in the config or use a key that has it",
      };
    const names = result.body?.secrets;
    return {
      names: (Array.isArray(names) ? names.filter(isString) : []).filter((name) => SECRET_NAME_RE.test(name)),
      exists: true,
    };
  } catch (error) {
    if (error instanceof KeyRefusedError || error instanceof EndpointRedirectError) throw error;
    return {
      names: [],
      warning: `could not list the app's stored secrets (${error instanceof Error ? error.message : String(error)}); only the declared ones are bound`,
    };
  }
}

export async function listCloudSecrets(credentials: CloudCredentials, project: string): Promise<string[]> {
  const result = await secretCall(credentials, project, "list", {
    method: "GET",
    path: `/v1/apps/${project}/secrets`,
  });
  const names = result.body?.secrets;
  return Array.isArray(names) ? names.filter(isString) : [];
}

/** What the Cloud adds to a secrets write: a stored secret that the app's bindings do not declare never reaches the Worker's env. */
export type SecretWarning = { code: string; name: string; message: string; fix: string };

export type SecretWrite = { generation: number | undefined; warnings: SecretWarning[] };

function secretWrite(body: JsonObject | undefined): SecretWrite {
  const generation = body?.record_generation;
  const warnings: SecretWarning[] = [];
  const sent = body?.warnings;
  if (Array.isArray(sent))
    for (const entry of sent) {
      const w = jsonObject(entry);
      if (w && isString(w.code) && isString(w.name) && isString(w.message))
        warnings.push({ code: w.code, name: w.name, message: w.message, fix: isString(w.fix) ? w.fix : "" });
    }
  return { generation: isSafeInteger(generation) ? generation : undefined, warnings };
}

/** One line per warning: what happened, then the exact fix. */
export function secretWarningLines(warnings: SecretWarning[]): string[] {
  return warnings.map((w) => (w.fix ? `${w.message}; ${w.fix}` : w.message));
}

export async function putCloudSecret(
  credentials: CloudCredentials,
  project: string,
  name: string,
  value: string,
): Promise<SecretWrite> {
  const result = await secretCall(credentials, project, "write", {
    method: "PUT",
    path: `/v1/apps/${project}/secrets/${name}`,
    json: { value },
  });
  return secretWrite(result.body);
}

type SecretsPatchBody = { set?: Record<string, string>; delete?: string[] };

export async function patchCloudSecrets(
  credentials: CloudCredentials,
  project: string,
  patch: { set: Record<string, string>; delete: string[] },
): Promise<SecretWrite> {
  const body: SecretsPatchBody = {};
  if (Object.keys(patch.set).length > 0) body.set = patch.set;
  if (patch.delete.length > 0) body.delete = patch.delete;
  const result = await secretCall(credentials, project, "write", {
    method: "PATCH",
    path: `/v1/apps/${project}/secrets`,
    json: body,
  });
  return secretWrite(result.body);
}

export async function deleteCloudSecret(
  credentials: CloudCredentials,
  project: string,
  name: string,
): Promise<number | undefined> {
  const result = await secretCall(
    credentials,
    project,
    "write",
    { method: "DELETE", path: `/v1/apps/${project}/secrets/${name}` },
    name,
  );
  const generation = result.body?.record_generation;
  return isSafeInteger(generation) ? generation : undefined;
}

/**
 * The values of `deploy --secrets-file <file>`, as Wrangler reads it: JSON `{"NAME": "value"}` when the file parses as JSON (a null is left out, any other non-string value is
 * refused), otherwise a `.dev.vars` or `.env` file with `dev`'s dotenv parser (a file with no assignment is refused). An empty value is a value, as in Wrangler: it is sent and it
 * counts for `secrets.required`. Only the file named is read; `.dev.vars` is never picked up implicitly on a deploy. Names only in every message.
 */
export async function readSecretsFile(path: string): Promise<{ values: Record<string, string>; warnings: string[] }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") throw new EnvFileError(`env file not found: ${path}`);
    throw new EnvFileError(`could not read ${path}: ${code ?? "unknown error"}`);
  }
  const entries: { key: string; value: string }[] = [];
  const warnings: string[] = [];
  let json: ReturnType<typeof parseJsonValue> | undefined;
  try {
    json = parseJsonValue(text);
  } catch {
    json = undefined;
  }
  if (json !== undefined) {
    const object = jsonObject(json);
    if (!object) {
      const message = `The contents of "${path}" is not valid. It should be a JSON object of string values.`;
      throw new CloudError(message, messageFailure(message));
    }
    for (const [key, value] of Object.entries(object)) {
      if (value === null) continue;
      if (!isString(value)) {
        const message = `${path}: the value of ${key} is not a string (null leaves a name out)`;
        const failure: Failure = {
          what: `the value of ${key} is not a string (null leaves a name out), in ${path}`,
        };
        throw new CloudError(message, failure);
      }
      entries.push({ key, value });
    }
  } else {
    const parsed = parseDotenv(text, path);
    if (parsed.entries.length === 0) {
      const message = `The contents of "${path}" is not valid.`;
      throw new CloudError(message, messageFailure(message));
    }
    warnings.push(...parsed.warnings);
    entries.push(...parsed.entries);
  }
  const values: Record<string, string> = {};
  const bad = entries.filter((entry) => !SECRET_NAME_RE.test(entry.key)).map((entry) => entry.key);
  if (bad.length > 0) {
    const message = `${path}: secret names must be JavaScript identifiers (letters, digits, _); not valid: ${bad.join(", ")}`;
    const failure: Failure = {
      what: `secret names must be JavaScript identifiers (letters, digits, _); not valid: ${bad.join(", ")}, in ${path}`,
    };
    throw new CloudError(message, failure);
  }
  for (const entry of entries) values[entry.key] = entry.value;
  return { values, warnings };
}

/**
 * Secrets the config declares (`secrets.required` in wrangler.jsonc, `secrets` in the legacy file) that the app holds no value for. Reading one of them fails at request time
 * with "secret not set", where Cloudflare gives undefined, so a deploy says so up front and names the two ways to set it.
 */
export function unsetSecretWarnings(unset: string[]): string[] {
  if (unset.length === 0) return [];
  const names = unset.join(", ");
  return [
    `${unset.length === 1 ? "the secret" : "the secrets"} ${names} ${unset.length === 1 ? "is" : "are"} declared but not set: the app fails when it reads ${unset.length === 1 ? "it" : "one of them"} (Cloudflare gives undefined). Set ${unset.length === 1 ? "it" : "them"} with \`sproutboat secrets put <NAME>\` once this deploy is live, or deploy with --secrets-file <file>`,
  ];
}
