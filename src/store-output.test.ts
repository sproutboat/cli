import { describe, expect, test } from "bun:test";
import {
  formatPlaintextWarning,
  migrationMoveLine,
  removedFromValue,
  savedStoreValue,
  storeLineValue,
} from "./store-output";

const plain = { color: false };

describe("store wording", () => {
  test("the plain-file fallback warning is the exact three lines on stderr, with an amber ! in colour", () => {
    expect(formatPlaintextWarning("/home/deploy/.config/sproutboat/profiles.json", plain)).toEqual([
      { stream: "err", text: "! no keychain is available here, so the key is saved in plain text" },
      { stream: "err", text: "  /home/deploy/.config/sproutboat/profiles.json  (readable by your user only)" },
      { stream: "err", text: "  in CI, use SPROUTBOAT_API_TOKEN instead of logging in" },
    ]);
    expect(formatPlaintextWarning("/x/profiles.json", { color: true })[0].text).toBe(
      "\x1b[33m!\x1b[0m no keychain is available here, so the key is saved in plain text",
    );
    expect(formatPlaintextWarning("/x/profiles.json", plain, { forced: true })[0].text).toBe(
      "! saving the key in plain text (--insecure-storage)",
    );
  });

  test("saved store values name the item for the keychain and plain file for the fallback", () => {
    expect(savedStoreValue("keychain", "dash.sproutboat.com/acme", "darwin")).toBe(
      "macOS keychain: sproutboat-cli / dash.sproutboat.com/acme",
    );
    expect(savedStoreValue("keychain", "127.0.0.1:8787/acme", "linux")).toBe(
      "Linux secret service: sproutboat-cli / 127.0.0.1:8787/acme",
    );
    expect(savedStoreValue("file", "dash.sproutboat.com/acme", "darwin")).toBe("plain file");
  });

  test("whoami store line names one team's item, a shared keychain label, the plain file path or mixed stores", () => {
    expect(
      storeLineValue(
        [{ slug: "acme", store: "keychain", item: "dash.sproutboat.com/acme" }],
        "/x/profiles.json",
        "darwin",
      ),
    ).toBe("macOS keychain (item sproutboat-cli / dash.sproutboat.com/acme)");
    expect(
      storeLineValue(
        [
          { slug: "acme", store: "keychain", item: "dash.sproutboat.com/acme" },
          { slug: "side", store: "keychain", item: "dash.sproutboat.com/side" },
        ],
        "/x/profiles.json",
        "darwin",
      ),
    ).toBe("macOS keychain");
    expect(storeLineValue([{ slug: "acme", store: "file" }], "/x/profiles.json", "linux")).toBe(
      "plain file at /x/profiles.json",
    );
    expect(
      storeLineValue(
        [
          { slug: "acme", store: "keychain", item: "dash/acme" },
          { slug: "side", store: "file" },
        ],
        "/x/profiles.json",
        "win32",
      ),
    ).toBe("acme: Windows credential manager; side: plain file at /x/profiles.json");
    expect(storeLineValue([], "/x/profiles.json", "darwin")).toBe("");
  });

  test("logout removal, migration move line and platform keychain labels", () => {
    expect(removedFromValue("keychain", "darwin")).toBe("the key from the macOS keychain");
    expect(removedFromValue("keychain", "linux")).toBe("the key from the Linux secret service");
    expect(removedFromValue("keychain", "win32")).toBe("the key from the Windows credential manager");
    expect(removedFromValue("file", "darwin")).toBe("the key from the plain file");
    expect(removedFromValue(undefined)).toBe("the key from this machine");
    expect(migrationMoveLine("keychain", "darwin")).toBe("… moving saved logins into the macOS keychain (one time)");
    expect(migrationMoveLine("file", "linux")).toBe("… moving saved logins into the plain file (one time)");
  });

  test("no emoji, em dash or en dash", () => {
    const text = [
      ...formatPlaintextWarning("/x/profiles.json", plain).map((line) => line.text),
      savedStoreValue("keychain", "dash/acme", "darwin"),
      storeLineValue([{ slug: "acme", store: "file" }], "/x/profiles.json", "darwin"),
      migrationMoveLine("keychain", "darwin"),
    ].join("\n");
    expect(text).not.toMatch(/\p{Extended_Pictographic}|\u2014|\u2013/u);
  });
});
