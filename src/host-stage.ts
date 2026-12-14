/**
 * What the box compiles for `deploy --host`: the handler bundled here (so the box needs no node_modules and no registry) and the
 * project's wrangler file with `main` pointing at the bundle. The rest of the file, comments included, is left as it is.
 */
import { applyEdits, modify } from "jsonc-parser";

/** Where the bundle sits in the staged project, relative to the wrangler file. */
export const BUNDLE_PATH = "dist/worker.js";

export function withBundledMain(wranglerText: string): string {
  return applyEdits(
    wranglerText,
    modify(wranglerText, ["main"], BUNDLE_PATH, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
    }),
  );
}

/** Why the box cannot compile this project and the laptop has to, or undefined when it can. */
export function projectBlocksBoxBuild(input: { assetsOnly: boolean; assets: string | undefined }): string | undefined {
  if (input.assetsOnly) return "assets-only project";
  if (input.assets === "dist" || input.assets?.startsWith("dist/")) return "assets folder is dist/";
  return undefined;
}
