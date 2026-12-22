export const HEARTBEAT_TITLE: string;
export const SILENT_TITLE: string;
export const SILENT_AFTER_MINUTES: number;
export function heartbeatTime(body: string | null | undefined): number | undefined;
export function decide(input: {
  heartbeatBody: string | undefined;
  now: Date;
  silentIssue?: number | undefined;
  thresholdMinutes?: number;
}): { action: "none" | "open" | "comment" | "close"; lastHeartbeat: string | undefined; ageMinutes: number | undefined; issue?: number };
export function silentIssueBody(lastHeartbeat: string | undefined, ageMinutes: number | undefined): string;
export function silentComment(lastHeartbeat: string | undefined, ageMinutes: number | undefined, now: Date): string;
export function recoveredComment(lastHeartbeat: string | undefined, now: Date): string;
