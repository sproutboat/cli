/**
 * The one deploy format (design 032, user decision 2026-11-29): `sproutboat deploy` uploads the project's bundled module with
 * Cloudflare-shaped metadata (`kind: "bundle"`) and the Cloud emits and compiles it. This file chooses between that and the legacy
 * `kind: "generated"` upload (the CLI's own emit), which stays for what a bundle cannot carry yet, such as an older compatibility date.
 */
import { fromConfig, type UploadMetadata } from "@sproutboat/emit";
import type { SproutboatConfig } from "./config";
import { WORKERS_COMPAT_FLOOR } from "./wrangler-config";

/** The Cloud's cap on code per bundle upload (esm, cjs and text modules together); a larger bundle goes the legacy way. */
export const BUNDLE_CODE_MAX_BYTES = 4 * 1024 * 1024;
export const BUNDLE_MAIN_MODULE = "index.js";

export type BundleModule = { name: string; type: "esm"; content: string };
export type BundleUpload = { mainModule: string; modules: BundleModule[]; metadata: UploadMetadata };
export type UploadChoice = { kind: "bundle"; upload: BundleUpload } | { kind: "generated"; why: string };

/**
 * Secret values ride in the metadata as `secret_text` (the Cloud takes them out at its edge and seals them, so they never reach a build
 * record), which also lands them with the build instead of after it. A name the config declares without a value stays a bare name.
 */
export function withSecretValues(metadata: UploadMetadata, values: Record<string, string> | undefined): UploadMetadata {
  if (!values || Object.keys(values).length === 0) return metadata;
  const given = new Map(Object.entries(values));
  const bindings = metadata.bindings.map((binding) => {
    if (binding.type !== "secret_text" || !given.has(binding.name)) return binding;
    const text = given.get(binding.name)!;
    given.delete(binding.name);
    return { ...binding, text };
  });
  for (const [name, text] of given) bindings.push({ type: "secret_text", name, text });
  return { ...metadata, bindings };
}

/** From this date a named Durable Object moves to a hex id on first use, and nothing moves it back. */
const NAMED_OBJECT_MOVE_DATE = "2026-10-29";

/** For a config whose named objects can look empty once the older date is kept again (after CLI 0.69.0 to 0.81.0 raised it). */
export function hiddenObjectsWarning(
  config: Pick<SproutboatConfig, "compatibility_date" | "durable_objects">,
): string | undefined {
  if (Object.keys(config.durable_objects ?? {}).length === 0 || config.compatibility_date >= NAMED_OBJECT_MOVE_DATE)
    return undefined;
  return `durable_objects with a compatibility_date before ${NAMED_OBJECT_MOVE_DATE}: if CLI 0.69.0 to 0.81.0 deployed this app to the Cloud, its named objects look empty under this date. Set compatibility_date to ${WORKERS_COMPAT_FLOOR} instead, and await the calls that then return Promises. An app never deployed that way needs no change.`;
}

/** Why this project cannot go as a bundle (and so goes the legacy way), or undefined. */
export function bundleBlocker(
  config: Pick<SproutboatConfig, "compatibility_date">,
  code: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (env.SPROUTBOAT_UPLOAD === "generated") return "SPROUTBOAT_UPLOAD=generated";
  // The Cloud builds a bundle with an older date as this floor. Only a sproutboat.jsonc still has one here.
  if (config.compatibility_date < WORKERS_COMPAT_FLOOR)
    return `compatibility_date is before ${WORKERS_COMPAT_FLOOR}, and a bundle upload would be built as ${WORKERS_COMPAT_FLOOR}`;
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > BUNDLE_CODE_MAX_BYTES)
    return `the bundled module is ${(bytes / 1048576).toFixed(1)} MiB; a bundle upload takes at most ${BUNDLE_CODE_MAX_BYTES / 1048576} MiB of code`;
  return undefined;
}

export function chooseUpload(input: {
  config: SproutboatConfig;
  code: string;
  secrets?: Record<string, string>;
  env?: Record<string, string | undefined>;
}): UploadChoice {
  const why = bundleBlocker(input.config, input.code, input.env);
  if (why !== undefined) return { kind: "generated", why };
  const metadata = withSecretValues(fromConfig(input.config, { mainModule: BUNDLE_MAIN_MODULE }), input.secrets);
  return {
    kind: "bundle",
    upload: {
      mainModule: BUNDLE_MAIN_MODULE,
      modules: [{ name: BUNDLE_MAIN_MODULE, type: "esm", content: input.code }],
      metadata,
    },
  };
}
