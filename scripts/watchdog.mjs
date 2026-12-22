// The dead-man's switch for Night Shift. The Clerk edits the issue "Night Shift heartbeat" at the end of
// every tick and puts `<!-- night-shift:heartbeat {"ts":"<ISO time>"} -->` in its body. The workflow
// .github/workflows/watchdog.yml runs this file every 30 minutes: when the last heartbeat is older than
// 75 minutes it opens (or comments on) the issue "Night Shift is silent", and closes it when the
// heartbeat is back. `decide` is the whole decision and is a pure function (test/watchdog.test.ts);
// the rest only talks to GitHub through `gh`, with the workflow's GITHUB_TOKEN.
import { execFileSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const HEARTBEAT_TITLE = "Night Shift heartbeat";
export const SILENT_TITLE = "Night Shift is silent";
export const SILENT_AFTER_MINUTES = 75;
const MARKER = /<!-- night-shift:heartbeat (\{[^}]*\}) -->/;
const MINUTE_MS = 60_000;

/**
 * The time of the last heartbeat in an issue body, in ms, or undefined when the marker is missing or
 * has no usable `ts`.
 * @param {string | null | undefined} body
 * @returns {number | undefined}
 */
export function heartbeatTime(body) {
  const json = MARKER.exec(body ?? "")?.[1];
  if (json === undefined) {
    return undefined;
  }
  try {
    const ts = /** @type {{ ts?: unknown }} */ (JSON.parse(json)).ts;
    const time = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    return Number.isNaN(time) ? undefined : time;
  } catch {
    return undefined;
  }
}

/**
 * What the watchdog does now.
 * - heartbeat issue missing: nothing (Night Shift was never deployed here, or has not ticked yet);
 * - older than `thresholdMinutes` (or no readable marker): open "Night Shift is silent", or comment on the open one;
 * - fresh and a silent issue is open: close it with a note;
 * - fresh and none open: nothing.
 * @param {{ heartbeatBody: string | undefined, now: Date, silentIssue?: number | undefined, thresholdMinutes?: number }} input
 * @returns {{ action: "none" | "open" | "comment" | "close", lastHeartbeat: string | undefined, ageMinutes: number | undefined, issue?: number }}
 */
export function decide({ heartbeatBody, now, silentIssue, thresholdMinutes = SILENT_AFTER_MINUTES }) {
  if (heartbeatBody === undefined) {
    return { action: "none", lastHeartbeat: undefined, ageMinutes: undefined };
  }
  const last = heartbeatTime(heartbeatBody);
  const ageMinutes = last === undefined ? undefined : Math.floor((now.getTime() - last) / MINUTE_MS);
  const lastHeartbeat = last === undefined ? undefined : new Date(last).toISOString();
  const silent = ageMinutes === undefined || ageMinutes > thresholdMinutes;
  if (silent) {
    return silentIssue === undefined ? { action: "open", lastHeartbeat, ageMinutes } : { action: "comment", lastHeartbeat, ageMinutes, issue: silentIssue };
  }
  return silentIssue === undefined ? { action: "none", lastHeartbeat, ageMinutes } : { action: "close", lastHeartbeat, ageMinutes, issue: silentIssue };
}

/**
 * @param {string | undefined} lastHeartbeat
 * @param {number | undefined} ageMinutes
 */
function status(lastHeartbeat, ageMinutes) {
  return lastHeartbeat === undefined
    ? "The heartbeat issue has no readable time."
    : `Last heartbeat: ${lastHeartbeat} (${String(ageMinutes)} minutes ago).`;
}

/**
 * The first commands to run, shared by the issue and its comments.
 * @returns {string}
 */
function firstCommands() {
  return [
    "First commands:",
    "",
    "```sh",
    "ssh nst-cluster 'kubectl -n night-shift get pods -o wide'",
    "ssh nst-cluster 'kubectl -n night-shift describe pod -l app=night-shift | tail -20'",
    "```",
  ].join("\n");
}

/**
 * @param {string | undefined} lastHeartbeat
 * @param {number | undefined} ageMinutes
 * @returns {string}
 */
export function silentIssueBody(lastHeartbeat, ageMinutes) {
  return [
    `Night Shift has not written its heartbeat for more than ${String(SILENT_AFTER_MINUTES)} minutes: nothing is watching the clusters, sites and tracker.`,
    "",
    status(lastHeartbeat, ageMinutes),
    "",
    firstCommands(),
    "",
    'Opened by the watchdog workflow. It closes this issue when the heartbeat ("Night Shift heartbeat") is fresh again.',
  ].join("\n");
}

/**
 * @param {string | undefined} lastHeartbeat
 * @param {number | undefined} ageMinutes
 * @param {Date} now
 * @returns {string}
 */
export function silentComment(lastHeartbeat, ageMinutes, now) {
  return [`Still silent at ${now.toISOString()}.`, "", status(lastHeartbeat, ageMinutes), "", firstCommands()].join("\n");
}

/**
 * @param {string | undefined} lastHeartbeat
 * @param {Date} now
 * @returns {string}
 */
export function recoveredComment(lastHeartbeat, now) {
  return `Night Shift is back: the heartbeat of ${lastHeartbeat ?? "unknown time"} is fresh at ${now.toISOString()}. Closing.`;
}

/**
 * @param {string[]} args
 * @returns {string}
 */
function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

/**
 * @param {string} repo
 * @param {string} title
 * @returns {{ number: number, title: string, body: string }[]}
 */
function openIssues(repo, title) {
  const out = gh(["issue", "list", "--repo", repo, "--label", "night-shift", "--state", "open", "--search", `"${title}" in:title`, "--json", "number,title,body", "--limit", "100"]);
  return /** @type {{ number: number, title: string, body: string }[]} */ (JSON.parse(out)).filter((issue) => issue.title === title);
}

/**
 * @param {string} repo
 * @param {string} name
 * @param {string} color
 * @param {string} description
 */
function ensureLabel(repo, name, color, description) {
  try {
    gh(["label", "create", name, "--repo", repo, "--color", color, "--description", description]);
  } catch {
    // It exists already.
  }
}

function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (repo === undefined || repo === "") {
    throw new Error("GITHUB_REPOSITORY is not set");
  }
  const now = new Date();
  const heartbeat = openIssues(repo, HEARTBEAT_TITLE)[0];
  const silent = openIssues(repo, SILENT_TITLE).sort((a, b) => a.number - b.number)[0];
  const result = decide({ heartbeatBody: heartbeat?.body, now, silentIssue: silent?.number });
  process.stdout.write(`${JSON.stringify({ ...result, now: now.toISOString() })}\n`);
  switch (result.action) {
    case "open":
      ensureLabel(repo, "night-shift", "1d76db", "Filed by Night Shift: one issue per problem");
      ensureLabel(repo, "severity:critical", "b60205", "Night Shift: something is down");
      gh(["issue", "create", "--repo", repo, "--title", SILENT_TITLE, "--label", "night-shift", "--label", "severity:critical", "--body", silentIssueBody(result.lastHeartbeat, result.ageMinutes)]);
      break;
    case "comment":
      gh(["issue", "comment", String(result.issue), "--repo", repo, "--body", silentComment(result.lastHeartbeat, result.ageMinutes, now)]);
      break;
    case "close":
      gh(["issue", "close", String(result.issue), "--repo", repo, "--comment", recoveredComment(result.lastHeartbeat, now)]);
      break;
    case "none":
      break;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
