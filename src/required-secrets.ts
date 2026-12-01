/**
 * Wrangler's `secrets.required`: the secrets a Worker cannot run without. `wrangler deploy` refuses a deploy that would leave one unset; so does this CLI, and so does the Cloud
 * (a deploy through the API, a Git push or the Alchemy provider never passes the CLI). The wording is Wrangler's; only the commands are ours. Names only, never values.
 */

/** Names the config requires that the app holds no value for, and this deploy does not set (`--secrets-file`). */
export function missingRequiredSecrets(
  required: readonly string[],
  stored: readonly string[],
  fromFile: readonly string[],
): string[] {
  const have = new Set([...stored, ...fromFile]);
  return required.filter((name) => !have.has(name));
}

/**
 * Wrangler's message for a deploy with required secrets unset. `firstDeploy`: the app does not exist yet (the Cloud has nowhere to keep a secret before the first
 * deploy), so `secrets put` is not an option, as for a Worker that does not exist on Cloudflare; `undefined`: not known (the Cloud refused it, and says nothing about that).
 */
export function requiredSecretsMessage(names: readonly string[], firstDeploy?: boolean): string {
  const list = `The following required secrets have not been set: ${names.join(", ")}`;
  if (firstDeploy === true)
    return `${list}\nThis app does not exist yet, so secrets cannot be set in advance with \`sproutboat secrets put\`.\nTo deploy a new app with secrets, supply them via a secrets file:\n  sproutboat deploy --secrets-file <path-to-file>\nwhere the file contains lines in the format \`SECRET_NAME=value\` (a .dev.vars or .env file).`;
  return `${list}\nUse \`sproutboat secrets put <NAME>\` to set secrets before deploying,\nor supply them when deploying with \`sproutboat deploy --secrets-file <path-to-file>\`.`;
}
