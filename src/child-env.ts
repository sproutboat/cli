/** The variables that carry a Sproutboat key: SPROUTBOAT_API_TOKEN and its older name (cloud.ts envToken). */
const CREDENTIAL_VARIABLES = ["SPROUTBOAT_API_TOKEN", "SPROUTBOAT_TOKEN"];

/** A copy of `env` without the Sproutboat key, for a program the CLI starts that has no use for it. */
export function withoutCredentials(env = process.env) {
  const copy = { ...env };
  // Windows variable names ignore case, and the copy does not.
  for (const name of Object.keys(copy)) if (CREDENTIAL_VARIABLES.includes(name.toUpperCase())) delete copy[name];
  return copy;
}
