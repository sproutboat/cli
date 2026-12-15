/** What a program file is built for, from its first bytes: `Linux x86-64`, `macOS arm64`, or undefined when it is not one we know. */
export function describeBinary(head: Uint8Array): string | undefined {
  if (head.length >= 20 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    const machine = head[18] | (head[19] << 8);
    const arch = machine === 0x3e ? "x86-64" : machine === 0xb7 ? "arm64" : undefined;
    return arch === undefined ? "Linux" : `Linux ${arch}`;
  }
  if (head.length >= 8 && head[0] === 0xcf && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe) {
    const cpu = head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24);
    const arch = cpu === 0x01000007 ? "x86-64" : cpu === 0x0100000c ? "arm64" : undefined;
    return arch === undefined ? "macOS" : `macOS ${arch}`;
  }
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return "Windows";
  return undefined;
}

/** `macOS arm64`, `Linux x86-64`: the machine this runs on, spelled as `describeBinary` spells a program. */
export function thisMachine(platform: string = process.platform, arch: string = process.arch): string {
  const os =
    platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform === "win32" ? "Windows" : platform;
  return `${os} ${arch === "x64" ? "x86-64" : arch}`;
}
