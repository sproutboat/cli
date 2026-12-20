/** What `login` and `logout` print: status lines, the device-code prompt, the wait line and warnings. Pure functions of
 * the state and the style, so tests assert the exact lines and streams. */
import type { Failure } from "./failure";
import { formatStep } from "./host-output";
import { painter } from "./style";

export const LOGIN_WAIT_CAP_MS = 5 * 60 * 1000;
export const LOGIN_WAIT_STEP_MS = 10 * 1000;
export const LOGIN_WAIT_HINT = "(the code works for 5 min, ctrl-c cancels)";
const LABEL_WIDTH = 10;

export type LoginLine = { stream: "out" | "err"; text: string };

/** An amber `!` line; the streams rule keeps warnings on stderr. */
export function formatWarning(message: string, style: { color: boolean }): LoginLine {
  return { stream: "err", text: `${painter(style.color)("33")("!")} ${message}` };
}

/** The device link, the code once in bold, and the browser prompt or the headless warning. */
export function formatLoginIntro(
  input: { link: string; code: string; opened: boolean },
  style: { color: boolean },
): LoginLine[] {
  const paint = painter(style.color);
  const codeLine = `  ${"code".padEnd(LABEL_WIDTH)}${paint("1")(input.code)}   ${paint("2")(
    input.opened ? "check that the browser shows the same code" : "check that the page shows the same code",
  )}`;
  if (input.opened)
    return [
      { stream: "out", text: paint("2")("… opening your browser") },
      { stream: "out", text: `  ${input.link}` },
      { stream: "out", text: codeLine },
    ];
  return [
    formatWarning("could not open a browser here", style),
    { stream: "out", text: "  open this link on any device where you are signed in:" },
    { stream: "out", text: `  ${input.link}` },
    { stream: "out", text: codeLine },
  ];
}

/** `… waiting for approval  20 s  (the code works for 5 min, ctrl-c cancels)`; the last line at the cap drops the hint. */
export function formatLoginWait(
  elapsedMs: number,
  style: { color: boolean },
  options: { hint?: boolean } = {},
): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hint = options.hint === false ? "" : `  ${LOGIN_WAIT_HINT}`;
  return painter(style.color)("2")(`… waiting for approval  ${seconds} s${hint}`);
}

/** `✓ approved         robin@example.test, as developer on acme`. */
export function formatLoginApproved(
  input: { email?: string; role?: string; slug: string },
  style: { color: boolean },
): LoginLine {
  const who =
    input.email && input.email.length > 0
      ? `${input.email}, as ${input.role || "member"} on ${input.slug}`
      : input.role
        ? `${input.role} on ${input.slug}`
        : input.slug;
  return {
    stream: "out",
    text: formatStep({ mark: "ok", step: "approved", value: who }, { verbosity: "normal", ...style }),
  };
}

/** The lines after the device flow saved the key: saved, key, logged in, and the next command. */
export function formatLoginComplete(
  input: { slug: string; keyName: string; nextAccount?: string; savedValue?: string },
  style: { color: boolean },
): LoginLine[] {
  const lines: LoginLine[] = [
    {
      stream: "out",
      text: formatStep(
        { mark: "ok", step: "saved", value: input.savedValue ?? `the key for ${input.slug}` },
        { verbosity: "normal", ...style },
      ),
    },
  ];
  if (input.keyName.length > 0) lines.push({ stream: "out", text: `  ${"key".padEnd(LABEL_WIDTH)}${input.keyName}` });
  lines.push({
    stream: "out",
    text: formatStep({ mark: "ok", step: "logged in", value: input.slug }, { verbosity: "normal", ...style }),
  });
  if (input.nextAccount !== undefined)
    lines.push({ stream: "err", text: `  next: sproutboat login --account ${input.nextAccount}` });
  else lines.push({ stream: "out", text: "  next: sproutboat whoami" });
  return lines;
}

/** The shared failure shapes for a login that was denied or expired (including the 5 minute cap). */
export function loginDeniedFailure(): Failure {
  return { what: "the login was denied in the browser", why: "nothing was saved" };
}

export function loginExpiredFailure(): Failure {
  return { what: "the login code expired before it was approved", next: "sproutboat login" };
}

export type LogoutView = {
  slug: string;
  host: string;
  keyName?: string;
  server: "revoked" | "already-gone" | "unreachable";
  remaining: readonly string[];
  envToken?: boolean;
  /** Where the local key was removed from: `the key from the macOS keychain`, `the key from the plain file`. */
  removedFrom?: string;
};

/** The logout steps: revoked on the server (or the unreachable warning), removed here, logged out, and the rest. */
export function formatLogout(view: LogoutView, style: { color: boolean }): LoginLine[] {
  const paint = painter(style.color);
  const lines: LoginLine[] = [];
  const key = view.keyName && view.keyName.length > 0 ? view.keyName : `the key for ${view.slug}`;
  if (view.server === "unreachable") {
    lines.push(formatWarning(`could not reach ${view.host}, so the key may still work`, style));
    lines.push({ stream: "err", text: `  next: delete it under Settings, API keys on ${view.host}` });
  } else if (view.server === "revoked") {
    lines.push({
      stream: "out",
      text: formatStep(
        { mark: "ok", step: "revoked", value: `${key} on the server` },
        { verbosity: "normal", ...style },
      ),
    });
  } else {
    lines.push({
      stream: "out",
      text: formatStep(
        { mark: "ok", step: "revoked", value: "the key was already revoked on the server" },
        { verbosity: "normal", ...style },
      ),
    });
  }
  lines.push({
    stream: "out",
    text: formatStep(
      { mark: "ok", step: "removed", value: view.removedFrom ?? "the key from this machine" },
      { verbosity: "normal", ...style },
    ),
  });
  lines.push({
    stream: "out",
    text: formatStep({ mark: "ok", step: "logged out", value: view.slug }, { verbosity: "normal", ...style }),
  });
  for (const slug of view.remaining)
    lines.push({ stream: "out", text: `  still logged in to ${slug}: sproutboat logout --account ${slug}` });
  if (view.envToken)
    lines.push({ stream: "out", text: paint("2")("  SPROUTBOAT_API_TOKEN is set in this shell and still applies") });
  return lines;
}
