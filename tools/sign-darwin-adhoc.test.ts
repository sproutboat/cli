import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signDarwinAdhoc } from "./sign-darwin-adhoc";
import { verifyDarwinBinary } from "./verify-darwin-binary";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-sign-darwin-test-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const PAGE = 4096;
const OLD_SIGNATURE = 300; // a Developer ID signature is a few KB; its content is irrelevant, it only has to be replaced

type Options = { staleBytes?: number; signatureBeforeEnd?: boolean; noSignatureCommand?: boolean };

/**
 * A thin x86_64 Mach-O the way `bun build --compile --target=bun-darwin-x64` leaves it: __TEXT, a __LINKEDIT whose tail is the template's
 * signature, and an LC_CODE_SIGNATURE for it. `staleBytes` of payload sit between the end of the old signed range and the signature.
 */
function template(options: Options = {}): Buffer {
  const dataoff = 5 * PAGE + 123 + (options.staleBytes ?? 0);
  const size = dataoff + OLD_SIGNATURE + (options.signatureBeforeEnd ? 50 : 0);
  const file = Buffer.alloc(size);
  for (let i = 0; i < size; i++) file[i] = (i * 31 + 7) & 0xff;
  file.writeUInt32LE(0xfeedfacf, 0);
  file.writeUInt32LE(0x01000007, 4); // x86_64
  file.writeUInt32LE(0x2, 12); // MH_EXECUTE
  file.writeUInt32LE(3, 16); // ncmds
  file.writeUInt32LE(72 + 72 + 16, 20);
  const segment = (at: number, name: string, vmsize: number, fileoff: number, filesize: number) => {
    file.fill(0, at, at + 72);
    file.writeUInt32LE(0x19, at);
    file.writeUInt32LE(72, at + 4);
    file.write(name, at + 8, "latin1");
    file.writeBigUInt64LE(BigInt(0x100000000 + fileoff), at + 24);
    file.writeBigUInt64LE(BigInt(vmsize), at + 32);
    file.writeBigUInt64LE(BigInt(fileoff), at + 40);
    file.writeBigUInt64LE(BigInt(filesize), at + 48);
  };
  segment(32, "__TEXT", 2 * PAGE, 0, 2 * PAGE);
  segment(104, "__LINKEDIT", 4 * PAGE, 4 * PAGE, size - 4 * PAGE);
  if (options.noSignatureCommand) {
    file.writeUInt32LE(0x1b, 176); // LC_UUID in the place of the signature command
  } else {
    file.writeUInt32LE(0x1d, 176);
  }
  file.writeUInt32LE(16, 180);
  file.writeUInt32LE(dataoff, 184);
  file.writeUInt32LE(OLD_SIGNATURE, 188);
  file.writeUInt32BE(0xfade0cc0, dataoff); // the template's own blob
  return file;
}

async function check(bytes: Buffer, name: string) {
  const path = join(root, name);
  await writeFile(path, bytes);
  return verifyDarwinBinary(path, "x64");
}

test("a stale template signature is replaced by an intact ad-hoc one", async () => {
  const signed = signDarwinAdhoc(template({ staleBytes: 6 * PAGE }));
  const report = await check(signed, "after");
  expect(report.problems).toEqual([]);
  expect(report).toMatchObject({
    adhoc: true,
    identifier: "a.out",
    pageSize: PAGE,
    codeLimit: 11 * PAGE + 123,
    pages: 12,
    badPages: 0,
    bytesAfterSignature: 0,
  });
});

test("everything before the signature is kept, apart from the sizes in the load commands", async () => {
  const input = template();
  const signed = signDarwinAdhoc(input);
  const dataoff = 5 * PAGE + 123;
  const changed: number[] = [];
  for (let i = 0; i < dataoff; i++) if (input[i] !== signed[i]) changed.push(i);
  // LC_CODE_SIGNATURE.datasize (188..191), __LINKEDIT vmsize (136..143) and filesize (152..159) only.
  expect(changed.every((i) => (i >= 136 && i < 144) || (i >= 152 && i < 160) || (i >= 188 && i < 192))).toBe(true);
  expect(signed.readUInt32LE(184)).toBe(dataoff);
  expect(signed.readUInt32LE(188)).toBe(signed.length - dataoff);
  expect(Number(signed.readBigUInt64LE(152))).toBe(signed.length - 4 * PAGE); // __LINKEDIT filesize ends the file
  expect(Number(signed.readBigUInt64LE(136)) % PAGE).toBe(0);
});

test("signing is deterministic and repeating it changes nothing", () => {
  const once = signDarwinAdhoc(template());
  expect(signDarwinAdhoc(template()).equals(once)).toBe(true);
  expect(signDarwinAdhoc(once).equals(once)).toBe(true);
});

test("a byte changed after signing is caught by the verifier", async () => {
  const signed = signDarwinAdhoc(template());
  signed[3 * PAGE + 9] ^= 0xff;
  const report = await check(signed, "tampered");
  expect(report.badPages).toBe(1);
  expect(report.problems[0]).toContain("1 of 6 pages");
});

test("a file that is not a Mach-O with a trailing signature is refused", () => {
  expect(() => signDarwinAdhoc(Buffer.from("\x7fELF".padEnd(64, "\0")))).toThrow("Mach-O");
  expect(() => signDarwinAdhoc(template({ signatureBeforeEnd: true }))).toThrow("not the last thing");
  expect(() => signDarwinAdhoc(template({ noSignatureCommand: true }))).toThrow("no LC_CODE_SIGNATURE");
});

test("the command line signs a file in place and keeps its mode", async () => {
  const path = join(root, "cli");
  await writeFile(path, template({ staleBytes: PAGE }));
  await chmod(path, 0o755);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "sign-darwin-adhoc.ts"), path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);
  expect((await stat(path)).mode & 0o777).toBe(0o755);
  expect((await verifyDarwinBinary(path, "x64")).problems).toEqual([]);
  expect((await readFile(path)).length).toBeGreaterThan(5 * PAGE);
});
