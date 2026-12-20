import { z } from "zod";

/**
 * The two hidden lines in the body of a Fixer pull request. The Fixer writes them and the morning
 * report reads them from GitHub alone (the reporter has no access to the Fixer's machine):
 *
 * - `<!-- night-shift-fix {"issueKey","rule","session","attempt"} -->`, written when the PR opens;
 * - `<!-- night-shift-fix-gate {"result","attempt","conditions"} -->`, written by the gate watcher
 *   each time the gate result changes.
 *
 * A `>` never appears inside the JSON (it is written as `\u003e`), so the line cannot end early.
 */

/** The label every Fixer pull request carries; the morning report finds them by it. */
export const FIX_LABEL = "night-shift-fix";
export const MARKER_NAME = "night-shift-fix";
export const GATE_MARKER_NAME = "night-shift-fix-gate";

export const GATE_RESULTS = ["waiting", "ready", "passed", "retrying", "closed"] as const;
export type GateResult = (typeof GATE_RESULTS)[number];

export const prMarkerSchema = z.object({
  issueKey: z.string(),
  rule: z.string().default(""),
  session: z.string().default("unknown"),
  attempt: z.int().positive().default(1),
});
export type PrMarker = z.infer<typeof prMarkerSchema>;

export const gateMarkerSchema = z.object({
  result: z.enum(GATE_RESULTS),
  attempt: z.int().positive().default(1),
  /** What failed, one short text each: SonarQube conditions and failed checks. */
  conditions: z.array(z.string()).default([]),
});
export type GateMarker = z.infer<typeof gateMarkerSchema>;

function line(name: string, value: unknown): string {
  return `<!-- ${name} ${JSON.stringify(value).replaceAll(">", "\\u003e")} -->`;
}

export function prMarkerLine(marker: PrMarker): string {
  return line(MARKER_NAME, marker);
}

export function gateMarkerLine(marker: GateMarker): string {
  return line(GATE_MARKER_NAME, marker);
}

function findLine(body: string, name: string): string | undefined {
  return body.split("\n").find((text) => text.startsWith(`<!-- ${name} {`) && text.trimEnd().endsWith(" -->"));
}

function readLine<T>(body: string, name: string, schema: z.ZodType<T>): T | undefined {
  const text = findLine(body, name)?.trimEnd();
  if (text === undefined) {
    return undefined;
  }
  try {
    const parsed = schema.safeParse(JSON.parse(text.slice(`<!-- ${name} `.length, -" -->".length)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function readPrMarker(body: string): PrMarker | undefined {
  return readLine(body, MARKER_NAME, prMarkerSchema);
}

export function readGateMarker(body: string): GateMarker | undefined {
  return readLine(body, GATE_MARKER_NAME, gateMarkerSchema);
}

function replaceLine(body: string, name: string, next: string): string {
  const current = findLine(body, name);
  if (current === undefined) {
    return `${body.trimEnd()}\n${next}\n`;
  }
  return body.replace(current, () => next);
}

/** The body with its gate marker set (added after the PR marker, or replaced). */
export function withGateMarker(body: string, marker: GateMarker): string {
  return replaceLine(body, GATE_MARKER_NAME, gateMarkerLine(marker));
}

/** The body with its PR marker changed (a retry changes `attempt` and `session`). Unchanged when the body has none. */
export function withPrMarker(body: string, patch: Partial<PrMarker>): string {
  const current = readPrMarker(body);
  return current === undefined ? body : replaceLine(body, MARKER_NAME, prMarkerLine({ ...current, ...patch }));
}
