import { withoutCredentials } from "./child-env";

export type OpenUrlOptions = { platform?: NodeJS.Platform; env?: Record<string, string | undefined> };

/** Opens `url` in the browser; false when there is no opener or no display. The opener never gets the Sproutboat key. */
export function openInBrowser(url: string, options: OpenUrlOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const opener = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const headless = platform === "linux" && (!(env.DISPLAY || env.WAYLAND_DISPLAY) || env.SSH_CONNECTION);
  const path = Bun.which(opener, { PATH: env.PATH ?? "" });
  if (headless || path === null) return false;
  try {
    Bun.spawn(opener === "cmd" ? [path, "/c", "start", "", url] : [path, url], {
      env: withoutCredentials(env),
      stdout: "ignore",
      stderr: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}
