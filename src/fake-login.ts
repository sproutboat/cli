/**
 * Test helper: a profiles.json holding two stored logins, a decoy that is the default and the fake Cloud under a
 * name of its own, so a test can tell `--profile` from "whatever is stored". Nothing listens at the decoy.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_KEY } from "./cloud-fake";

export const DECOY_URL = "http://127.0.0.1:9";

export function fakeLogin(cloudUrl: string) {
  const dir = mkdtempSync(join(tmpdir(), "sb-fake-login-"));
  mkdirSync(join(dir, "sproutboat"), { recursive: true });
  const profile = `127.0.0.1-${new URL(cloudUrl).port}`;
  writeFileSync(
    join(dir, "sproutboat", "profiles.json"),
    JSON.stringify({
      version: 2,
      activeProfile: "default",
      profiles: {
        default: {
          endpoint: DECOY_URL,
          store: "file",
          teams: {},
          token: "nobody",
        },
        [profile]: {
          endpoint: cloudUrl,
          kind: "cloud",
          team: "acme",
          store: "file",
          teams: {
            acme: {
              id: "org_acme",
              name: "Acme Inc",
              role: "developer",
              keyId: "key_7f2a",
              keyName: "CLI on macbook-air.local (2026-12-15, 4k7f)",
              store: "file",
              token: FAKE_KEY,
            },
          },
        },
      },
    }),
  );
  return {
    dir,
    profile,
    env: { SPROUTBOAT_CONFIG_DIR: dir, SPROUTBOAT_API_URL: "", SPROUTBOAT_PROFILE: "", SPROUTBOAT_API_TOKEN: "" },
  };
}
