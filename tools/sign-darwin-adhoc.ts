// Ad-hoc signs a thin 64-bit Mach-O on any host, no Apple tooling: `bun tools/sign-darwin-adhoc.ts <path>`. Bun does this itself only for
// arm64 (src/exe_format/macho.rs); this writes the same signature shape for x64: one CodeDirectory (v0x20400, adhoc + linker-signed,
// identifier a.out, SHA-256 of every 4 KiB page before it) replacing the stale template signature at the tail of __LINKEDIT.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const MH_MAGIC_64 = 0xfeedfacf; // little-endian 64-bit Mach-O
const LC_SEGMENT_64 = 0x19;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CS_ADHOC = 0x2;
const CS_LINKER_SIGNED = 0x20000;
const CS_EXECSEG_MAIN_BINARY = 1n;
const HASH_SHA256 = 2;
const HASH_SIZE = 32;
const PAGE_SIZE = 4096;
const PAGE_SHIFT = 12;
const IDENTIFIER = "a.out";
const CODE_DIRECTORY_VERSION = 0x20400; // adds the executable segment fields
const CODE_DIRECTORY_HEADER = 88;
const SUPER_BLOB_HEADER = 12 + 8; // magic, length, count + one index entry (type, offset)

function align(value: number, to: number): number {
  return Math.ceil(value / to) * to;
}

function segmentName(bytes: Buffer, offset: number): string {
  const end = bytes.indexOf(0, offset);
  return bytes.toString("latin1", offset, end < 0 || end > offset + 16 ? offset + 16 : end);
}

/** Returns the signed bytes of a Mach-O whose signature is the last thing in the file; throws on anything else. */
export function signDarwinAdhoc(input: Buffer): Buffer {
  if (input.length < 32 || input.readUInt32LE(0) !== MH_MAGIC_64)
    throw new Error("not a thin 64-bit little-endian Mach-O file");
  const ncmds = input.readUInt32LE(16);
  const sizeofcmds = input.readUInt32LE(20);
  if (32 + sizeofcmds > input.length) throw new Error("the load commands run past the end of the file");

  let signatureCommand = -1;
  let linkeditCommand = -1;
  let text: { fileoff: number; filesize: number } | undefined;
  for (let offset = 32, i = 0; i < ncmds; i++) {
    const cmd = input.readUInt32LE(offset);
    const cmdsize = input.readUInt32LE(offset + 4);
    if (cmdsize < 8 || offset + cmdsize > 32 + sizeofcmds) throw new Error("malformed load command");
    if (cmd === LC_CODE_SIGNATURE) signatureCommand = offset;
    if (cmd === LC_SEGMENT_64) {
      const name = segmentName(input, offset + 8);
      if (name === "__LINKEDIT") linkeditCommand = offset;
      if (name === "__TEXT")
        text = {
          fileoff: Number(input.readBigUInt64LE(offset + 40)),
          filesize: Number(input.readBigUInt64LE(offset + 48)),
        };
    }
    offset += cmdsize;
  }
  if (signatureCommand < 0) throw new Error("no LC_CODE_SIGNATURE load command to replace");
  if (linkeditCommand < 0) throw new Error("no __LINKEDIT segment");
  if (!text) throw new Error("no __TEXT segment");

  const dataoff = input.readUInt32LE(signatureCommand + 8);
  const datasize = input.readUInt32LE(signatureCommand + 12);
  const linkeditFileoff = Number(input.readBigUInt64LE(linkeditCommand + 40));
  const linkeditFilesize = Number(input.readBigUInt64LE(linkeditCommand + 48));
  // The new signature goes where the old one starts, so the old one must be the tail of both the segment and the file.
  if (dataoff + datasize !== input.length) throw new Error("the signature is not the last thing in the file");
  if (linkeditFileoff + linkeditFilesize !== input.length) throw new Error("__LINKEDIT does not end the file");
  if (dataoff < linkeditFileoff) throw new Error("the signature starts before __LINKEDIT");

  const pages = Math.ceil(dataoff / PAGE_SIZE);
  const codeDirectoryLength = CODE_DIRECTORY_HEADER + IDENTIFIER.length + 1 + pages * HASH_SIZE;
  const signatureSize = SUPER_BLOB_HEADER + codeDirectoryLength;

  const output = Buffer.alloc(dataoff + signatureSize);
  input.copy(output, 0, 0, dataoff);
  output.writeUInt32LE(signatureSize, signatureCommand + 12);
  const newLinkeditFilesize = output.length - linkeditFileoff;
  output.writeBigUInt64LE(BigInt(align(newLinkeditFilesize, PAGE_SIZE)), linkeditCommand + 32); // vmsize
  output.writeBigUInt64LE(BigInt(newLinkeditFilesize), linkeditCommand + 48); // filesize

  // SuperBlob with a single CodeDirectory, all fields big-endian.
  const blob = output.subarray(dataoff);
  blob.writeUInt32BE(CSMAGIC_EMBEDDED_SIGNATURE, 0);
  blob.writeUInt32BE(signatureSize, 4);
  blob.writeUInt32BE(1, 8);
  blob.writeUInt32BE(0, 12); // slot 0: the CodeDirectory
  blob.writeUInt32BE(SUPER_BLOB_HEADER, 16);
  const cd = blob.subarray(SUPER_BLOB_HEADER);
  cd.writeUInt32BE(CSMAGIC_CODEDIRECTORY, 0);
  cd.writeUInt32BE(codeDirectoryLength, 4);
  cd.writeUInt32BE(CODE_DIRECTORY_VERSION, 8);
  cd.writeUInt32BE(CS_ADHOC | CS_LINKER_SIGNED, 12);
  cd.writeUInt32BE(CODE_DIRECTORY_HEADER + IDENTIFIER.length + 1, 16); // hashOffset
  cd.writeUInt32BE(CODE_DIRECTORY_HEADER, 20); // identOffset
  cd.writeUInt32BE(0, 24); // no special slots
  cd.writeUInt32BE(pages, 28);
  cd.writeUInt32BE(dataoff, 32); // codeLimit: everything before the signature
  cd.writeUInt8(HASH_SIZE, 36);
  cd.writeUInt8(HASH_SHA256, 37);
  cd.writeUInt8(PAGE_SHIFT, 39);
  cd.writeBigUInt64BE(BigInt(align(text.fileoff, PAGE_SIZE)), 64); // exec segment base, as Bun writes it
  cd.writeBigUInt64BE(BigInt(align(text.filesize, PAGE_SIZE)), 72);
  cd.writeBigUInt64BE(CS_EXECSEG_MAIN_BINARY, 80);
  cd.write(`${IDENTIFIER}\0`, CODE_DIRECTORY_HEADER, "latin1");
  const hashes = CODE_DIRECTORY_HEADER + IDENTIFIER.length + 1;
  for (let page = 0; page < pages; page++) {
    const start = page * PAGE_SIZE;
    // The last page is hashed as it is, not padded.
    createHash("sha256")
      .update(output.subarray(start, Math.min(start + PAGE_SIZE, dataoff)))
      .digest()
      .copy(cd, hashes + page * HASH_SIZE);
  }
  return output;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3) {
    console.error("usage: bun tools/sign-darwin-adhoc.ts <path>");
    process.exit(2);
  }
  try {
    const signed = signDarwinAdhoc(await readFile(path));
    await writeFile(path, signed);
    console.log(`${path}: ad-hoc signed (${signed.length} bytes)`);
  } catch (error) {
    console.error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
