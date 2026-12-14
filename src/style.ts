/** Green/leaf terminal styling. Every helper is a no-op when stdout is not a TTY or NO_COLOR is set, so piped output stays plain. */
export const colorEnabled = colorWanted(Boolean(process.stdout.isTTY), process.env);

/** Colour is for a terminal, and NO_COLOR (any non-empty value) turns it off there too; piped output is plain. */
export function colorWanted(isTTY: boolean, env: Record<string, string | undefined>): boolean {
  return isTTY && !env.NO_COLOR;
}

/** A paint function per colour code, on or off: the helpers below use the process's setting, a renderer under test its own. */
export const painter =
  (on: boolean) =>
  (code: string) =>
  (text: string): string =>
    on ? `\x1b[${code}m${text}\x1b[0m` : text;

const paint = painter(colorEnabled);

export const leaf = paint("32");
export const sprout = paint("92");
export const dim = paint("2");
export const bold = paint("1");
export const amber = paint("33");
export const rose = paint("31");

export const ok = (message: string): string => `${sprout("✓")} ${message}`;
export const step = (message: string): string => `${leaf("▸")} ${bold(message)}`;
