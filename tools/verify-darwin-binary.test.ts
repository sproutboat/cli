import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Arch, verifyDarwinBinary } from "./verify-darwin-binary";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-verify-darwin-test-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const PAGE = 4096;

type Options = { cpu?: number; unsigned?: boolean; trailing?: number; linkeditEnd?: number; linkeditVmsize?: number };

/** A thin 64-bit Mach-O with an LC_CODE_SIGNATURE whose CodeDirectory hashes every 4 KiB page of the bytes before it, and a __LINKEDIT ending with it. */
function machO(arch: Arch, options: Options = {}): Buffer {
  const cpu = options.cpu ?? (arch === "arm64" ? 0x0100000c : 0x01000007);
  const body = 3 * PAGE + 100; // three whole pages and a short last one
  const signedEnd = body;
  const file = Buffer.alloc(signedEnd);
  file.writeUInt32LE(0xfeedfacf, 0);
  file.writeUInt32LE(cpu, 4);
  file.writeUInt32LE(options.unsigned ? 0 : 2, 16); // ncmds
  file.writeUInt32LE(options.unsigned ? 0 : 16 + 72, 20); // sizeofcmds
  for (let i = 64; i < signedEnd; i++) file[i] = (i * 7) & 0xff;

  const pages = Math.ceil(signedEnd / PAGE);
  const ident = Buffer.from("test\0");
  const cdLength = 64 + ident.length + pages * 32;
  const cd = Buffer.alloc(cdLength);
  cd.writeUInt32BE(0xfade0c02, 0);
  cd.writeUInt32BE(cdLength, 4);
  cd.writeUInt32BE(0x20300, 8);
  cd.writeUInt32BE(0x2, 12); // CS_ADHOC
  cd.writeUInt32BE(64 + ident.length, 16); // hashOffset
  cd.writeUInt32BE(64, 20); // identOffset
  cd.writeUInt32BE(pages, 28);
  cd.writeUInt32BE(signedEnd, 32);
  cd.writeUInt8(32, 36);
  cd.writeUInt8(2, 37); // SHA-256
  cd.writeUInt8(12, 39); // 2^12 byte pages
  ident.copy(cd, 64);
  for (let page = 0; page < pages; page++) {
    const bytes = file.subarray(page * PAGE, Math.min((page + 1) * PAGE, signedEnd));
    createHash("sha256")
      .update(bytes)
      .digest()
      .copy(cd, 64 + ident.length + page * 32);
  }
  const superBlob = Buffer.alloc(20 + cdLength);
  superBlob.writeUInt32BE(0xfade0cc0, 0);
  superBlob.writeUInt32BE(superBlob.length, 4);
  superBlob.writeUInt32BE(1, 8);
  superBlob.writeUInt32BE(0, 12); // CodeDirectory
  superBlob.writeUInt32BE(20, 16);
  cd.copy(superBlob, 20);

  if (!options.unsigned) {
    file.writeUInt32LE(0x1d, 32); // LC_CODE_SIGNATURE
    file.writeUInt32LE(16, 36);
    file.writeUInt32LE(signedEnd, 40); // dataoff
    file.writeUInt32LE(superBlob.length, 44);
    const linkeditFileoff = 2 * PAGE;
    const linkeditFilesize = signedEnd + superBlob.length - linkeditFileoff + (options.linkeditEnd ?? 0);
    file.writeUInt32LE(0x19, 48); // LC_SEGMENT_64 __LINKEDIT
    file.writeUInt32LE(72, 52);
    file.write("__LINKEDIT", 56, "latin1");
    file.writeBigUInt64LE(BigInt(options.linkeditVmsize ?? Math.ceil(linkeditFilesize / PAGE) * PAGE), 80);
    file.writeBigUInt64LE(BigInt(linkeditFileoff), 88);
    file.writeBigUInt64LE(BigInt(linkeditFilesize), 96);
    // The load command sits in the first page, so hashes were computed over the file before it was written: recompute.
    createHash("sha256")
      .update(file.subarray(0, PAGE))
      .digest()
      .copy(cd, 64 + ident.length);
    cd.copy(superBlob, 20);
  }
  return Buffer.concat([file, options.unsigned ? Buffer.alloc(0) : superBlob, Buffer.alloc(options.trailing ?? 0)]);
}

async function write(name: string, bytes: Buffer): Promise<string> {
  const path = join(root, name);
  await writeFile(path, bytes);
  return path;
}

test("an intact ad-hoc signature passes for both architectures", async () => {
  for (const arch of ["arm64", "x64"] as const) {
    const report = await verifyDarwinBinary(await write(`ok-${arch}`, machO(arch)), arch);
    expect(report.problems).toEqual([]);
    expect(report).toMatchObject({ adhoc: true, identifier: "test", pages: 4, badPages: 0, bytesAfterSignature: 0 });
  }
});

test("a binary for the other architecture fails", async () => {
  const path = await write("wrong-arch", machO("x64"));
  await expect(verifyDarwinBinary(path, "arm64")).rejects.toThrow("is not arm64");
});

test("an unsigned binary and a non-Mach-O file fail", async () => {
  await expect(
    verifyDarwinBinary(await write("unsigned", machO("arm64", { unsigned: true })), "arm64"),
  ).rejects.toThrow("unsigned");
  await expect(
    verifyDarwinBinary(await write("elf", Buffer.from("\x7fELF".padEnd(64, "\0"))), "arm64"),
  ).rejects.toThrow("Mach-O");
});

test("a byte changed after signing is reported with the page count", async () => {
  const bytes = machO("arm64");
  bytes[2 * PAGE + 5] ^= 0xff;
  const report = await verifyDarwinBinary(await write("tampered", bytes), "arm64");
  expect(report.badPages).toBe(1);
  expect(report.problems[0]).toContain("1 of 4 pages");
  expect(report.problems[0]).toContain("page 2");
});

test("bytes after the signature are reported", async () => {
  const report = await verifyDarwinBinary(await write("trailing", machO("arm64", { trailing: 10 })), "arm64");
  expect(report.bytesAfterSignature).toBe(10);
  expect(report.problems).toEqual(["10 bytes follow the signature, unsigned"]);
});

test("a __LINKEDIT that does not end with the signature, or has too little address space, is reported", async () => {
  const long = await verifyDarwinBinary(await write("linkedit-long", machO("x64", { linkeditEnd: 16 })), "x64");
  expect(long.problems).toHaveLength(1);
  expect(long.problems[0]).toContain("__LINKEDIT ends at");
  const small = await verifyDarwinBinary(await write("linkedit-small", machO("x64", { linkeditVmsize: PAGE })), "x64");
  expect(small.problems).toHaveLength(1);
  expect(small.problems[0]).toContain("address space");
});

test("a tampered x64 binary is reported like an arm64 one", async () => {
  const bytes = machO("x64");
  bytes[PAGE + 1] ^= 0xff;
  const report = await verifyDarwinBinary(await write("tampered-x64", bytes), "x64");
  expect(report.badPages).toBe(1);
  expect(report.problems[0]).toContain("1 of 4 pages");
});

test("a truncated file fails instead of passing", async () => {
  const bytes = machO("arm64");
  await expect(
    verifyDarwinBinary(await write("truncated", bytes.subarray(0, bytes.length - 40)), "arm64"),
  ).rejects.toThrow();
});
