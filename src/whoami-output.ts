/** What `whoami` prints: one status line per stored team (mark, team, role and key name), the default team, and the
 * per-team failure lines. Pure functions of the teams and the style, so tests see the exact lines and streams. */
import { painter } from "./style";

export type WhoamiState = "ok" | "refused" | "unreachable";

export type WhoamiTeam = {
  team: string;
  role: string;
  keyName: string;
  state: WhoamiState;
  isDefault: boolean;
};

/** One line and the stream it belongs on: `✓` results go to stdout, `!` and `✗` lines with their next step to stderr. */
export type WhoamiLine = { stream: "out" | "err"; text: string };

const LABEL_WIDTH = 10;

/** The three lines a team key refusal uses everywhere else, as a failure (src/failure.ts has refusedKey); a row in a
 * multi-team list stays compact on the line, with its next command under it. */
export function formatWhoami(teams: readonly WhoamiTeam[], style: { color: boolean }): WhoamiLine[] {
  if (teams.length === 0) return [];
  const paint = painter(style.color);
  const width = Math.max(...teams.map((team) => team.team.length));
  const lines: WhoamiLine[] = [];
  for (const team of teams) {
    const name = team.team.padEnd(width);
    if (team.state === "ok") {
      const value = [team.role, team.keyName].filter((part) => part.length > 0).join(" · ");
      const line =
        value.length > 0 ? `${paint("92")("✓")} ${name}  ${paint("2")(value)}` : `${paint("92")("✓")} ${name}`;
      lines.push({ stream: "out", text: line });
    } else if (team.state === "refused") {
      lines.push({
        stream: "err",
        text: `${paint("31")("✗")} ${name}  key refused: it was revoked or has expired`,
      });
      lines.push({ stream: "err", text: `  next: sproutboat login --account ${team.team}` });
    } else {
      lines.push({
        stream: "err",
        text: `${paint("33")("!")} ${name}  could not check the key: the Cloud was unreachable`,
      });
    }
  }
  if (teams.length > 1 && teams.every((team) => team.state === "ok")) {
    const defaultTeam = teams.find((team) => team.isDefault);
    if (defaultTeam !== undefined)
      lines.push({ stream: "out", text: `  ${"default".padEnd(LABEL_WIDTH)}${defaultTeam.team}` });
  }
  return lines;
}
