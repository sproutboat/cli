import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")(
  "releasing a held session leaves nothing that keeps the process alive",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-hold-"));
    try {
      const ssh = join(dir, "ssh");
      writeFileSync(ssh, "#!/bin/sh\necho held\nexec cat >/dev/null\n");
      chmodSync(ssh, 0o755);
      const program = join(dir, "hold.ts");
      writeFileSync(
        program,
        `import { openSsh } from ${JSON.stringify(join(import.meta.dir, "host-ssh.ts"))};
const transport = await openSsh("host", { ssh: ${JSON.stringify(ssh)}, sharing: false });
const held = await transport.hold("lock");
await held.release();
const released = performance.now();
process.on("exit", () => console.log(Math.round(performance.now() - released)));
`,
      );
      const child = Bun.spawn([process.execPath, program], { stdout: "pipe", stderr: "inherit" });
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(code).toBe(0);
      expect(Number(out)).toBeLessThan(3000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
