/**
 * Build the platform package executable for this host; npm's root launcher resolves one at install time. No args: the host's
 * own target. `--target <os>-<arch>`: the host's target, spelled out for CI. Bun AOT builds only the platform it runs on,
 * so each CI leg runs on its own OS and architecture.
 */
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { signDarwinAdhoc } from "../tools/sign-darwin-adhoc";

type Target = { platform: "darwin" | "linux"; arch: "arm64" | "x64"; bunTarget: string };

const TARGETS: Target[] = [
  { platform: "darwin", arch: "arm64", bunTarget: "bun-darwin-arm64" },
  { platform: "darwin", arch: "x64", bunTarget: "bun-darwin-x64" },
  { platform: "linux", arch: "arm64", bunTarget: "bun-linux-arm64" },
  { platform: "linux", arch: "x64", bunTarget: "bun-linux-x64" },
];

function hostTarget(): Target {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : null;
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
  if (!platform || !arch) throw new Error(`unsupported release host ${process.platform}/${process.arch}`);
  const match = TARGETS.find((t) => t.platform === platform && t.arch === arch);
  if (!match) throw new Error(`no target entry for ${platform}/${arch}`);
  return match;
}

const root = resolve(import.meta.dir, "..");

async function buildOne(target: Target): Promise<void> {
  const packageDir = resolve(root, "platform-packages", `${target.platform}-${target.arch}`);
  const out = resolve(packageDir, "bin", "sproutboat");
  await mkdir(resolve(out, ".."), { recursive: true });
  await rm(resolve(packageDir, "bin", "esbuild"), { force: true });
  await rm(resolve(packageDir, "bin", "zig.tar.xz"), { force: true });
  // SAFETY: package.json is this release's manifest and npm requires its version.
  const version = ((await Bun.file(resolve(root, "package.json")).json()) as { version: string }).version;
  // SAFETY: every checked-in platform package manifest owns a required string version.
  const platformVersion = ((await Bun.file(resolve(packageDir, "package.json")).json()) as { version: string }).version;
  if (platformVersion !== version)
    throw new Error(`platform package version ${platformVersion} does not match root ${version}`);
  console.log(`building ${target.platform}-${target.arch}...`);
  const child = Bun.spawn(
    [
      process.execPath,
      "build",
      "--compile",
      "--aot",
      // The CLI runs Porffor's cached ESM launcher through its private __porffor mode, a dynamic import from disk.
      "--aot-allow-code-from-disk",
      // Keep the JIT build's startup autoload behavior; --aot defaults both off.
      "--compile-autoload-dotenv",
      "--compile-autoload-bunfig",
      "--format=esm",
      `--target=${target.bunTarget}`,
      "--define",
      `process.env.SPROUTBOAT_CLI_VERSION=${JSON.stringify(version)}`,
      "--outfile",
      out,
      "src/main.ts",
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
  );
  if ((await child.exited) !== 0) throw new Error(`compile failed for ${target.platform}-${target.arch}`);
  // Bun signs a darwin-arm64 executable ad hoc itself but leaves the stale Developer ID signature on darwin-x64: re-sign that one.
  if (target.platform === "darwin" && target.arch === "x64") await writeFile(out, signDarwinAdhoc(await readFile(out)));
  await copyFile(resolve(root, "THIRD_PARTY_NOTICES.md"), resolve(packageDir, "THIRD_PARTY_NOTICES.md"));
  await chmod(out, 0o755);
}

function named(spec: string): Target {
  const match = TARGETS.find((t) => `${t.platform}-${t.arch}` === spec);
  if (!match)
    throw new Error(
      `unknown target ${spec}; expected one of ${TARGETS.map((t) => `${t.platform}-${t.arch}`).join(", ")}`,
    );
  return match;
}

const host = hostTarget();
const hostName = `${host.platform}-${host.arch}`;
if (process.argv.includes("--all"))
  throw new Error(
    `Bun AOT builds only the host target (${hostName}); run build-cli.ts on each platform instead of --all`,
  );
const target = process.argv.includes("--target")
  ? named(process.argv[process.argv.indexOf("--target") + 1] ?? "")
  : host;
const targetName = `${target.platform}-${target.arch}`;
if (targetName !== hostName)
  throw new Error(`Bun AOT builds only the host target (${hostName}); cannot build ${targetName} here`);
await buildOne(target);
