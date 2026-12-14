// Release guard: `bun tools/verify-darwin-binary.ts <arm64|x64> <path>` exits 1 unless a Linux-built darwin binary has the right Mach-O CPU
// type and an intact code signature (parses, every page hash matches the file, ends both __LINKEDIT and the file). It is the hash check
// of `codesign --verify` on an ad-hoc signature (`rcodesign verify` rejects those); no chain, no notarization.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

export type Arch = "arm64" | "x64";

const MH_MAGIC_64 = 0xfeedfacf; // little-endian 64-bit Mach-O
const CPU_TYPE = { arm64: 0x0100000c, x64: 0x01000007 } satisfies Record<Arch, number>;
const LC_SEGMENT_64 = 0x19;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CS_ADHOC = 0x2;
const HASH_SHA256 = 2;

export type SignatureReport = {
  arch: Arch;
  fileSize: number;
  identifier: string;
  adhoc: boolean;
  codeLimit: number;
  pageSize: number;
  pages: number;
  /** Bytes between the end of the signature and the end of the file; 0 when the signature is last. */
  bytesAfterSignature: number;
  /** Pages whose SHA-256 differs from the CodeDirectory's. */
  badPages: number;
  /** What the integrity checks found wrong; empty when the signature is intact. */
  problems: string[];
};

/** Reads `length` bytes at `position`, failing on a short read: a truncated file is a failed check, never a pass. */
async function readAt(file: Awaited<ReturnType<typeof open>>, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new Error(`short read at ${position}: wanted ${length} bytes, got ${bytesRead}`);
  return buffer;
}

/** Throws when the architecture or the signature structure is wrong; integrity problems are returned in `problems`. */
export async function verifyDarwinBinary(path: string, arch: Arch): Promise<SignatureReport> {
  const file = await open(path, "r");
  try {
    const fileSize = (await file.stat()).size;
    const header = await readAt(file, 0, 32);
    if (header.readUInt32LE(0) !== MH_MAGIC_64) throw new Error("not a thin 64-bit little-endian Mach-O file");
    if (header.readUInt32LE(4) !== CPU_TYPE[arch])
      throw new Error(`Mach-O CPU type 0x${header.readUInt32LE(4).toString(16)} is not ${arch}`);
    const ncmds = header.readUInt32LE(16);
    const loadCommands = await readAt(file, 32, header.readUInt32LE(20));

    let dataoff = -1;
    let datasize = 0;
    let linkedit: { fileoff: number; filesize: number; vmsize: number } | undefined;
    for (let offset = 0, i = 0; i < ncmds; i++) {
      const cmd = loadCommands.readUInt32LE(offset);
      const cmdsize = loadCommands.readUInt32LE(offset + 4);
      if (cmdsize < 8) throw new Error("malformed load command");
      if (cmd === LC_SEGMENT_64 && loadCommands.toString("latin1", offset + 8, offset + 18) === "__LINKEDIT") {
        linkedit = {
          vmsize: Number(loadCommands.readBigUInt64LE(offset + 32)),
          fileoff: Number(loadCommands.readBigUInt64LE(offset + 40)),
          filesize: Number(loadCommands.readBigUInt64LE(offset + 48)),
        };
      }
      if (cmd === LC_CODE_SIGNATURE) {
        dataoff = loadCommands.readUInt32LE(offset + 8);
        datasize = loadCommands.readUInt32LE(offset + 12);
      }
      offset += cmdsize;
    }
    if (dataoff < 0) throw new Error("no LC_CODE_SIGNATURE load command: the binary is unsigned");
    if (dataoff + datasize > fileSize) throw new Error("the signature runs past the end of the file");

    const superBlob = await readAt(file, dataoff, datasize);
    if (superBlob.readUInt32BE(0) !== CSMAGIC_EMBEDDED_SIGNATURE)
      throw new Error("the signature is not an embedded SuperBlob");
    const blobCount = superBlob.readUInt32BE(8);
    let cdOffset = -1;
    for (let i = 0; i < blobCount; i++) {
      // Index entry: type (0 = CodeDirectory), offset from the start of the SuperBlob.
      if (superBlob.readUInt32BE(12 + i * 8) === 0) cdOffset = superBlob.readUInt32BE(16 + i * 8);
    }
    if (cdOffset < 0) throw new Error("the signature has no CodeDirectory");
    const cd = superBlob.subarray(cdOffset);
    if (cd.readUInt32BE(0) !== CSMAGIC_CODEDIRECTORY) throw new Error("the CodeDirectory has the wrong magic");

    const version = cd.readUInt32BE(8);
    const flags = cd.readUInt32BE(12);
    const hashOffset = cd.readUInt32BE(16);
    const identOffset = cd.readUInt32BE(20);
    const nCodeSlots = cd.readUInt32BE(28);
    let codeLimit = cd.readUInt32BE(32);
    const hashSize = cd.readUInt8(36);
    const hashType = cd.readUInt8(37);
    const pageShift = cd.readUInt8(39);
    if (version >= 0x20300 && codeLimit === 0) codeLimit = Number(cd.readBigUInt64BE(56));
    if (hashType !== HASH_SHA256 || hashSize !== 32)
      throw new Error(`CodeDirectory hash type ${hashType} is not SHA-256`);
    if (pageShift === 0) throw new Error("a CodeDirectory without paging is not what Bun produces");
    const pageSize = 2 ** pageShift;
    if (codeLimit > fileSize) throw new Error("the CodeDirectory covers more bytes than the file has");
    if (nCodeSlots !== Math.ceil(codeLimit / pageSize))
      throw new Error(
        `the CodeDirectory has ${nCodeSlots} page hashes for ${codeLimit} bytes of ${pageSize}-byte pages`,
      );
    const identEnd = cd.indexOf(0, identOffset);
    const identifier = cd.toString("utf8", identOffset, identEnd < 0 ? undefined : identEnd);

    // Every page of [0, codeLimit) hashes to the CodeDirectory's slot. The file is read in big blocks of whole pages.
    const problems: string[] = [];
    let badPages = 0;
    let firstBadPage = -1;
    const block = 1024 * pageSize;
    for (let page = 0; page * pageSize < codeLimit;) {
      const start = page * pageSize;
      const length = Math.min(block, codeLimit - start);
      const bytes = await readAt(file, start, length);
      for (let at = 0; at < length; at += pageSize, page++) {
        const digest = createHash("sha256")
          .update(bytes.subarray(at, Math.min(at + pageSize, length)))
          .digest();
        const expected = cd.subarray(hashOffset + page * hashSize, hashOffset + (page + 1) * hashSize);
        if (!digest.equals(expected)) {
          badPages++;
          if (firstBadPage < 0) firstBadPage = page;
        }
      }
    }
    if (badPages > 0)
      problems.push(
        `${badPages} of ${nCodeSlots} pages do not match the signature (first: page ${firstBadPage}): the file changed after it was signed`,
      );
    // The signature must be the last thing in the file and must begin where the signed range ends (nothing is left unsigned).
    const bytesAfterSignature = fileSize - (dataoff + datasize);
    if (codeLimit !== dataoff)
      problems.push(`the signed range ends at ${codeLimit} but the signature starts at ${dataoff}`);
    if (bytesAfterSignature !== 0) problems.push(`${bytesAfterSignature} bytes follow the signature, unsigned`);
    // dyld and the kernel map __LINKEDIT from the load command: it must end with the signature and fit its virtual size.
    if (!linkedit) problems.push("there is no __LINKEDIT segment");
    else {
      if (linkedit.fileoff + linkedit.filesize !== dataoff + datasize)
        problems.push(
          `__LINKEDIT ends at ${linkedit.fileoff + linkedit.filesize} but the signature ends at ${dataoff + datasize}`,
        );
      if (linkedit.vmsize < linkedit.filesize)
        problems.push(
          `__LINKEDIT has ${linkedit.vmsize} bytes of address space for ${linkedit.filesize} bytes of file`,
        );
    }
    return {
      arch,
      fileSize,
      identifier,
      adhoc: (flags & CS_ADHOC) !== 0,
      codeLimit,
      pageSize,
      pages: nCodeSlots,
      bytesAfterSignature,
      badPages,
      problems,
    };
  } finally {
    await file.close();
  }
}

if (import.meta.main) {
  const [arch, path, ...extra] = process.argv.slice(2);
  if ((arch !== "arm64" && arch !== "x64") || !path || extra.length > 0) {
    console.error("usage: bun tools/verify-darwin-binary.ts <arm64|x64> <path>");
    process.exit(2);
  }
  try {
    const report = await verifyDarwinBinary(path, arch);
    console.log(JSON.stringify(report));
    if (report.problems.length > 0) {
      for (const problem of report.problems) console.error(`${path}: ${problem}`);
      process.exit(1);
    }
  } catch (error) {
    console.error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
