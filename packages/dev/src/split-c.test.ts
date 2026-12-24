import { expect, test } from "bun:test";
import { splitUnit } from "./split-c";

const HEAD = [
  "#define PORF_SET_ONCE const",
  '#include "porf.h"',
  "extern u32 g_a;",
  "PORF_CC jsval p_f(jsval);",
  "typedef struct { int a; } pair;",
  "static inline __attribute__((always_inline)) u32 guard(void) {\n\treturn g_a;\n}",
];
const body = (name: string, text: string) => `PORF_CC jsval ${name}(jsval a) {\n${text}\n}`;
const unit = (...functions: string[]) => `${[...HEAD, ...functions].join("\n")}\n`;

test("splitUnit repeats the declarations and gives each function to one file", () => {
  const functions = ["p_f", "p_g", "p_h"].map((name) => body(name, `  return a; /* ${name} */`));
  const files = splitUnit(unit(...functions), 40);
  expect(files).toHaveLength(3);
  for (const [at, file] of files.entries()) {
    for (const piece of HEAD) expect(file).toContain(piece);
    for (const [other, text] of functions.entries()) expect(file.includes(text)).toBe(other === at);
  }
});

test("a brace in a string, a character, a comment or inline C at column 0 does not end a function", () => {
  const tricky = body("p_f", `  puts("}\\"}");\n  int c = '}'; // }\n  /* } */\n  if (c) {\n}\n  while (c) { c--; }`);
  const plain = body("p_g", "  return a;");
  const files = splitUnit(unit(tricky, plain), 20);
  expect(files).toHaveLength(2);
  expect(files[0]).toContain(tricky);
  expect(files[1]).toContain(plain);
});

test("a unit with something that cannot be in two files, or that is not understood, comes back whole", () => {
  const functions = [body("p_f", "  return a;"), body("p_g", "  return a;")];
  for (const extra of [
    "static u32 counter = 0;",
    "u32 table[2] = { 1, 2 };",
    "static int counter;",
    "static u32 next(void) {\n  return 1;\n}",
    "static inline u32 next(void) {\n  static u32 n;\n  return n++;\n}",
    "#define ONCE \\\n  static u32 n",
    "int (*handler)(int);",
    "__attribute__((aligned(16))) char buffer[16];",
    '__asm__(".globl x");',
  ]) {
    const source = unit(extra, ...functions);
    expect(splitUnit(source, 20)).toEqual([source]);
  }
  const late = unit(functions[0]!, "#define LATE 1", functions[1]!);
  expect(splitUnit(late, 20)).toEqual([late]);
  const open = `${unit(...functions)}int broken(void) {\n`;
  expect(splitUnit(open, 20)).toEqual([open]);
});

test("a small unit is not split", () => {
  const source = unit(body("p_f", "  return a;"), body("p_g", "  return a;"));
  expect(splitUnit(source, 1 << 20)).toEqual([source]);
});
