/**
 * What the box compiles for `deploy --host`: the handler bundled here (so the box needs no node_modules and no registry) and the
 * project's wrangler file with `main` pointing at the bundle. The rest of the file, comments included, is left as it is.
 */
import { resolve } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { assetsRefusal, servedWith } from "./assets-guard";
import { jsonObject, type JsonValue } from "./json";
import { parseWranglerSource } from "./wrangler-config";

/**
 * Where the bundle sits in the staged project, beside the wrangler file. At the root it cannot be inside an assets folder, and
 * it is not under a dot folder: sproutd's build hash skips `.sproutboat/`, so a bundle there would reuse a stale module.
 */
export const BUNDLE_PATH = "worker.js";

/**
 * Where a local build for deploy --host writes module.so, build.json and the wrangler file, in the project. Never dist/:
 * that is often the assets folder, which the release serves. --host refuses assets in .sproutboat/, so they cannot meet.
 */
export const HOST_BUILD_DIR = ".sproutboat/sproutd-build";

/** Why deploy --host cannot send this assets folder (already checked by assetsPathForHost), or undefined when it can. */
export function hostAssetsRefusal(projectDir: string, assets: string): string | undefined {
  const refusal = assetsRefusal(projectDir, assets);
  if (refusal !== undefined) return refusal;
  // A symlink could still lead the assets folder into the build folder.
  if (servedWith(resolve(projectDir, assets), resolve(projectDir, HOST_BUILD_DIR)))
    return `assets.directory "${assets}" leads into ${HOST_BUILD_DIR}, where the build is written: put the assets in a folder of their own`;
  return undefined;
}

/** Why the staged project cannot hold this assets folder next to its own files, or undefined when it can. */
export function stagedNameClash(assets: string | undefined, wranglerName: string): string | undefined {
  const top = assets?.split("/")[0];
  if (top === BUNDLE_PATH || top === wranglerName)
    return `assets.directory "${assets}" has the name of a file deploy --host puts beside it (${top}): rename the folder`;
  return undefined;
}

export function withBundledMain(wranglerText: string): string {
  return applyEdits(
    wranglerText,
    modify(wranglerText, ["main"], BUNDLE_PATH, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    }),
  );
}

/** The first sproutd whose kit reads a `wrangler.toml` project (its `sproutd build` writes the JSON copy beside the module). */
export const TOML_SINCE = "2026.12.14";

/** `2026.12.14`, `2026.12.14.2` or `2026.12.14-rc.1` as numbers to compare; undefined for anything else (a kit folder, `latest`). */
function dateVersion(version: string): number[] | undefined {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d+))?(?:-rc\.\d+)?$/.exec(version);
  return match === null ? undefined : [1, 2, 3, 4].map((at) => Number(match[at] ?? 0));
}

/** Why a sproutd of this version cannot compile a wrangler.toml project, or undefined when it can (or when the version is not a date). */
export function tomlBlocker(version: string | undefined): string | undefined {
  const have = version === undefined ? undefined : dateVersion(version);
  if (have === undefined) return undefined;
  const need = dateVersion(TOML_SINCE)!;
  const at = need.findIndex((part, index) => have[index] !== part);
  if (at < 0 || have[at]! > need[at]!) return undefined;
  return `sproutd ${version} cannot read wrangler.toml (${TOML_SINCE} is the first that does): upgrade it, or use wrangler.jsonc`;
}

/** A value JSON cannot carry as TOML wrote it, with the key it is at; walks what the TOML parser returned. */
function refuseUnJsonable(value: JsonValue, path: string, file: string): void {
  if (value instanceof Date)
    throw new Error(
      `${file}: \`${path}\` is a TOML date or time value: put it in quotes if it is a string (for example compatibility_date = "2026-11-22")`,
    );
  if (value === Infinity || value === -Infinity || Number.isNaN(value))
    throw new Error(`${file}: \`${path}\` is not a finite number`);
  if (Array.isArray(value)) return value.forEach((entry, index) => refuseUnJsonable(entry, `${path}[${index}]`, file));
  const table = jsonObject(value);
  if (table !== undefined)
    for (const [key, entry] of Object.entries(table))
      refuseUnJsonable(entry, path === "" ? key : `${path}.${key}`, file);
}

/**
 * A wrangler.toml as the wrangler.jsonc the kit would write for it: the same tables, as JSON, with `main` set. What the kit reads
 * is exactly this file, so the box compiles the project the user wrote. A TOML date or time cannot be JSON without changing its
 * meaning (an unquoted `compatibility_date = 2026-11-22`), so it is refused with its key, as the kit does.
 */
export function tomlToJsonc(text: string, file: string): string {
  const parsed = parseWranglerSource(text, "wrangler-toml");
  if (!parsed.ok) throw new Error(`${file} is not valid TOML: ${parsed.error.split("\n")[0]}`);
  refuseUnJsonable(parsed.raw, "", file);
  return `${JSON.stringify({ ...parsed.raw, main: BUNDLE_PATH }, null, 2)}\n`;
}

/** The wrangler file as it goes into the staged project: its name there, and its text with `main` on the bundle. */
export type StagedWrangler = { name: string; text: string };

export function stagedWrangler(configFile: string, text: string): StagedWrangler {
  if (configFile.endsWith(".toml")) return { name: "wrangler.jsonc", text: tomlToJsonc(text, configFile) };
  return { name: configFile, text: withBundledMain(text) };
}

/** Why the box cannot compile this project and the laptop has to, or undefined when it can. */
export function projectBlocksBoxBuild(input: { assetsOnly: boolean; assets: string | undefined }): string | undefined {
  if (input.assetsOnly) return "assets-only project";
  if (input.assets === "dist" || input.assets?.startsWith("dist/")) return "assets folder is dist/";
  return undefined;
}
