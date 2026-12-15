/** The writer for stderr. `console.error` makes Bun paint the whole line red on a terminal, so only the mark may be red. */
export function writeErr(line: string): void {
  process.stderr.write(`${line}\n`);
}
