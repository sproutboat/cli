import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ignoredSettings, projectEnv } from "./project-env";

const root = mkdtempSync(join(tmpdir(), "sb-project-env-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function folder(files: Record<string, string>): string {
  const dir = join(root, String(n++));
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const SHELL = { PATH: "/usr/bin:/bin", HOME: root, SHELL_VALUE: "from the shell", EMPTY: "" };

/** What a process gets when Bun itself loads the files, as the CLI did up to 0.81.0. */
async function bunLoads(dir: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(text);
}

const TEXTS = [
  'A=1\nexport B="two" # note\nC: three\nD:four\nE = five # six\nF=\n',
  "A='it''s'\nB=`x\"y`\nC=\"a\\nb\\tc\\\"d\"\nD='a\\nb'\nE=\"say 'hi'\"\n",
  "\uFEFFA=bom\r\nB=\"line one\r\nline two\"\r\nC='x\ry'\rD=cr\r",
  'NAME="abc\nCLOUDFLARE_ENV=staging\n',
  'DIR="C:\\dir\\"\nCLOUDFLARE_ENV=staging\nA=\'open\n',
  'A=\nB=\n\n"next"\nC\n=split\nexport D=1\nexport=2\nexport \nE=3\n',
  "A=$SHELL_VALUE\nB=${SHELL_VALUE}!\nC=${NONE:-default}\nD=${NONE:-${A}}\nE=\\$A\nF=$A$B\nG='$A'\nH=$NONE\nI=${EMPTY:-x}\n",
  "A=$B\nB=$C\nC=1\nD=$D\nE=${A\nF=${A:+x}\nG=$\nH=$$A\nI=${}\nJ=cost $5\nK=${A:-\\}}\n",
  "A=1\nA=2\n1X=3\nA-B.C=4\n=5\n# A=6\n #B=7\nB=8 9\t\nC==x=\nD=a#b\nSHELL_VALUE=no\nEMPTY=no\n",
  "constructor=y\nÄ=1\nB=é $SHELL_VALUE 🌱\n",
];

test("a .env file means what it means to Bun: quotes, escapes, comments and $NAME", async () => {
  await Promise.all(
    TEXTS.map(async (text) => {
      const dir = folder({ ".env": text });
      expect({ ...projectEnv(dir, SHELL).app }, text).toEqual(await bunLoads(dir, SHELL));
    }),
  );
});

test("the files, their order and the mode are Bun's", async () => {
  const names = ["", ".local", ".development", ".production", ".test"].map((end) => `.env${end}`);
  const all = [...names, ".env.development.local", ".env.production.local", ".env.test.local"];
  const text = (file: string, at: number) =>
    `A=${file}\nV${at}=$A\nW${at % 3}=${file}\nCLOUDFLARE_ENV=${file.slice(5)}\n`;
  const full = Object.fromEntries(all.map((file, at) => [file, text(file, at)]));
  const { ".env.development.local": _, ".env.test.local": _t, ...some } = full;
  const modes: Record<string, string>[] = [
    {},
    { NODE_ENV: "test" },
    { NODE_ENV: "production" },
    { BUN_ENV: "test", NODE_ENV: "production" },
    { BUN_ENV: "", NODE_ENV: "production" },
    { CLOUDFLARE_ENV: "" },
  ];
  await Promise.all(
    [full, some].flatMap((files) =>
      modes.map(async (mode) => {
        const dir = folder(files);
        const env = { ...SHELL, ...mode };
        expect({ ...projectEnv(dir, env).app }, JSON.stringify(mode)).toEqual(await bunLoads(dir, env));
      }),
    ),
  );
});

test("a long value and a long broken line are read quickly", () => {
  const long = "x".repeat(2_000_000);
  expect(projectEnv(folder({ ".env": `A="${long}"\nB=1\n` }), {}).app).toEqual({ A: long, B: "1" });
  expect(projectEnv(folder({ ".env": `A="${long}\nB=1\n` }), {}).app.B).toBe("1");
  expect(projectEnv(folder({ ".env": `${" ".repeat(200_000)}A${" ".repeat(200_000)}\nB=1\n` }), {}).app.B).toBe("1");
});

test("a folder, a named pipe and no file give nothing", () => {
  const dir = folder({});
  mkdirSync(join(dir, ".env"));
  expect(Bun.spawnSync(["mkfifo", join(dir, ".env.local")]).exitCode).toBe(0);
  expect(projectEnv(dir, { A: "1" }).app).toEqual({ A: "1" });
  expect(projectEnv(join(root, "absent"), { A: "1" }).app).toEqual({ A: "1" });
});

test("the CLI takes only its project settings from a file, and the shell wins, also when empty", () => {
  const text = [
    "CLOUDFLARE_ENV=staging",
    "SPROUTBOAT_API_TOKEN=file-token",
    "SPROUTBOAT_ACCOUNT=file-team",
    "SPROUTBOAT_LIMITS_MEMORY_MB=64",
    "SPROUTBOAT_ZIG=/tmp/zig",
    "SPROUTBOAT_FLTO=",
    "SPROUTBOAT_API_URL=https://other.example",
    "XDG_CONFIG_HOME=/tmp/x",
    "HTTPS_PROXY=http://127.0.0.1:1",
    "PATH=/tmp",
  ].join("\n");
  const dir = folder({ ".env": text });
  const defined = (env: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
  expect(defined(projectEnv(dir, {}).cli)).toEqual({
    CLOUDFLARE_ENV: "staging",
    SPROUTBOAT_API_TOKEN: "file-token",
    SPROUTBOAT_ACCOUNT: "file-team",
    SPROUTBOAT_LIMITS_MEMORY_MB: "64",
  });
  const shell = { SPROUTBOAT_API_TOKEN: "", SPROUTBOAT_ACCOUNT: "mine", CLOUDFLARE_ENV: "" };
  expect(defined(projectEnv(dir, shell).cli)).toEqual({ ...shell, SPROUTBOAT_LIMITS_MEMORY_MB: "64" });
  expect(
    ignoredSettings(
      ["SPROUTBOAT_ZIG", "SPROUTBOAT_FLTO", "SPROUTBOAT_ACCOUNT", "SPROUTBOAT_API_URL"],
      projectEnv(dir, {}),
    ),
  ).toEqual(["SPROUTBOAT_ZIG"]);
});

test("an address in a file is reported unless the shell gives a value", () => {
  const dir = folder({ ".env": "SPROUTBOAT_API_URL=https://a.example\n", ".env.local": "SPROUTBOAT_CONFIG_DIR=/x\n" });
  const url = { name: "SPROUTBOAT_API_URL", file: ".env" } as const;
  const config = { name: "SPROUTBOAT_CONFIG_DIR", file: ".env.local" } as const;
  expect(projectEnv(dir, {}).addressInFile).toEqual([config, url]);
  expect(projectEnv(dir, { SPROUTBOAT_API_URL: "", SPROUTBOAT_CONFIG_DIR: "/y" }).addressInFile).toEqual([url]);
  expect(projectEnv(dir, { SPROUTBOAT_API_URL: "https://b.example" }).addressInFile).toEqual([config]);
  const unset = folder({ ".env": "SPROUTBOAT_API_URL=https://a.example\n", ".env.local": "SPROUTBOAT_API_URL=\n" });
  expect(projectEnv(unset, {}).addressInFile).toEqual([]);
});

test("a token is the shell's when the shell set it or when a file only names it", () => {
  const dir = folder({ ".env": "SPROUTBOAT_API_TOKEN=$B\nB=x$SECRET\nSPROUTBOAT_TOKEN=${C:-plain}\nC=own\n" });
  const project = projectEnv(folder({ ".env": "B=x$SECRET\nSPROUTBOAT_API_TOKEN=$B\n" }), { SECRET: "s" });
  expect(project.app.SPROUTBOAT_API_TOKEN).toBe("xs");
  expect(project.fromShell("SPROUTBOAT_API_TOKEN")).toBe(true);
  expect(projectEnv(dir, { SECRET: "s" }).fromShell("SPROUTBOAT_TOKEN")).toBe(false);
  expect(projectEnv(dir, { SPROUTBOAT_TOKEN: "t" }).fromShell("SPROUTBOAT_TOKEN")).toBe(true);
});

// The commands, not the function: --no-env-file keeps Bun from loading the files itself, as in the released program.
test("commands use the .env of the folder they were started in, also with --cwd, and `run` hands it to the app", async () => {
  const dir = folder({
    ".env": "CLOUDFLARE_ENV=staging\nSB_DATA_DIR=/data/shop\nSPROUTBOAT_API_URL=https://other.example\n",
  });
  const app = join(dir, "app");
  mkdirSync(join(app, "dist"), { recursive: true });
  writeFileSync(join(app, ".env"), 'NAME="open\nCLOUDFLARE_ENV=other\n');
  writeFileSync(join(app, "index.js"), 'export default { fetch() { return new Response("x"); } };\n');
  writeFileSync(
    join(app, "wrangler.jsonc"),
    '{"name":"shop","main":"index.js","compatibility_date":"2026-11-22","env":{"staging":{},"other":{}}}',
  );
  for (const name of ["shop", "shop-staging", "shop-other"]) {
    writeFileSync(join(app, "dist", name), '#!/bin/sh\necho "app sees $SB_DATA_DIR"\n');
    chmodSync(join(app, "dist", name), 0o755);
  }
  const { CLOUDFLARE_ENV: _a, BUN_ENV: _b, NODE_ENV: _c, SPROUTBOAT_API_URL: _d, ...inherited } = process.env;
  const run = async (args: string[], cwd: string) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), ...args], {
      cwd,
      env: { ...inherited, SPROUTBOAT_NO_UPDATE_CHECK: "1", SPROUTBOAT_CONFIG_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, out + err).toBe(0);
    return out + err;
  };
  expect(await run(["--cwd", "app", "run", "--check"], dir)).toContain("ready to launch shop-staging ");
  expect(await run(["run", "app"], dir)).toContain("app sees /data/shop\n");
  expect(await run(["run", "--check"], app)).toContain("ready to launch shop-other ");
  expect(await run(["--cwd", "app", "check"], dir)).toContain("shop-staging");
}, 30000);
