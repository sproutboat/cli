/** What `whoami` prints: one status line per stored team (mark, team, role and key name), the default team, email,
 * and the per-team failure lines. Pure functions of the teams and the style, so tests see the exact lines and streams. */
import { painter } from "./style";

export type WhoamiState = "ok" | "refused" | "unreachable" | "missing";

export type WhoamiTeam = {
  team: string;
  /** The team's display name, shown as `acme (Acme Inc)` when it differs from the slug. */
  name?: string;
  role: string;
  keyName: string;
  state: WhoamiState;
  isDefault: boolean;
};

/** `store` is one line, or one line per key (the first is labelled, the rest line up under it). */
export type WhoamiInfo = { email?: string; store?: readonly string[] };

/** One line and the stream it belongs on: `✓` results go to stdout, `!` and `✗` lines with their next step to stderr. */
export type WhoamiLine = { stream: "out" | "err"; text: string };

const LABEL_WIDTH = 10;

const teamLabel = (team: WhoamiTeam): string =>
  team.name !== undefined && team.name.length > 0 && team.name !== team.team
    ? `${team.team} (${team.name})`
    : team.team;

/** The three lines a team key refusal uses everywhere else, as a failure (src/failure.ts has refusedKey); a row in a
 * multi-team list stays compact on the line, with its next command under it. */
export function formatWhoami(
  teams: readonly WhoamiTeam[],
  style: { color: boolean },
  info: WhoamiInfo = {},
): WhoamiLine[] {
  if (teams.length === 0) return [];
  const paint = painter(style.color);
  const width = Math.max(...teams.map((team) => teamLabel(team).length));
  const lines: WhoamiLine[] = [];
  for (const team of teams) {
    const name = teamLabel(team).padEnd(width);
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
    } else if (team.state === "missing") {
      lines.push({
        stream: "err",
        text: `${paint("33")("!")} ${name}  could not read its key from the keychain`,
      });
      lines.push({ stream: "err", text: `  next: sproutboat login --account ${team.team}` });
    } else {
      lines.push({
        stream: "err",
        text: `${paint("33")("!")} ${name}  could not check the key: the Cloud was unreachable`,
      });
    }
  }
  if (teams.length > 1) {
    const defaultTeam = teams.find((team) => team.isDefault);
    if (defaultTeam !== undefined)
      lines.push({ stream: "out", text: `  ${"default".padEnd(LABEL_WIDTH)}${defaultTeam.team}` });
  }
  if (info.email !== undefined && info.email.length > 0)
    lines.push({ stream: "out", text: `  ${"email".padEnd(LABEL_WIDTH)}${paint("2")(info.email)}` });
  (info.store ?? [])
    .filter((store) => store.length > 0)
    .forEach((store, index) =>
      lines.push({ stream: "out", text: `  ${(index === 0 ? "store" : "").padEnd(LABEL_WIDTH)}${store}` }),
    );
  return lines;
}
