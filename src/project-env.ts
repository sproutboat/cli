import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseDotenv } from "./env-file";

/**
 * CLOUDFLARE_ENV from the shell, else from the folder's .env files (as in Wrangler). It is the one setting of the CLI those files
 * may carry: it only picks an environment that the config in the same folder defines, and losing it would target another app.
 */
export function cloudflareEnv(
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (env.CLOUDFLARE_ENV !== undefined) return env.CLOUDFLARE_ENV || undefined;
  const mode = env.NODE_ENV === "production" || env.NODE_ENV === "test" ? env.NODE_ENV : "development";
  // The files and the order in which the CLI's runtime loaded them up to 0.81.0; the first one that sets the name wins.
  const files = [...(mode === "test" ? [] : [".env.local"]), `.env.${mode}`, ".env"];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(resolve(cwd, file), "utf8");
    } catch {
      continue; // absent, or a folder: `.env` is a common name for a Python environment
    }
    const entry = parseDotenv(text, file).entries.find((e) => e.key === "CLOUDFLARE_ENV");
    if (entry) return entry.value || undefined;
  }
  return undefined;
}
