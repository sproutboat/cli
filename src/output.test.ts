import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import { helpText } from "./surface";

describe("stderr lines", () => {
  test("on a terminal a line written with writeErr carries no colour of its own", async () => {
    const chunks: string[] = [];
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { writeErr } from "./src/output"; writeErr("! plain warning"); writeErr("\\x1b[31m✗\\x1b[0m the mark only")`,
      ],
      {
        cwd: join(import.meta.dir, ".."),
        terminal: { cols: 100, rows: 10, data: (_terminal, data) => void chunks.push(new TextDecoder().decode(data)) },
      },
    );
    await child.exited;
    expect(chunks.join("")).toBe("! plain warning\r\n\x1b[31m✗\x1b[0m the mark only\r\n");
  });

  test("the CLI never prints through console.error or console.warn, which Bun paints red on a terminal", async () => {
    const offenders: string[] = [];
    const root = join(import.meta.dir, "..");
    for (const pattern of ["src/**/*.ts", "packages/dev/src/**/*.ts"]) {
      for await (const file of new Glob(pattern).scan({ cwd: root })) {
        if (file.endsWith(".test.ts") || file.endsWith("templates-embedded.ts") || file.endsWith("host-fake.ts"))
          continue;
        if (/console\.(error|warn)\(/.test(await Bun.file(join(root, file)).text())) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("wording", () => {
  test("the command list has no em or en dash", () => {
    expect(helpText()).not.toMatch(/[—–]/);
  });

  test("the first line of the command list names the tool and says what it does", () => {
    expect(helpText().split("\n")[0]).toBe("sproutboat: Build and deploy JavaScript handlers as tiny native binaries.");
  });
});
