import type { Schedule } from "./config.ts";

/**
 * When ticks start and when the morning report is due. Pure functions of a time and the
 * `schedule` part of the config: no clock is read here.
 */

const MINUTE_MS = 60_000;

/** The length of one tick slot in milliseconds. */
export function tickIntervalMs(schedule: Pick<Schedule, "tickMinutes">): number {
  return schedule.tickMinutes * MINUTE_MS;
}

/**
 * The slot a time falls in. Slots are counted from the epoch, so with 30 minutes they start on
 * the hour and the half hour, whenever the process started.
 */
export function slotOf(ms: number, schedule: Pick<Schedule, "tickMinutes">): number {
  return Math.floor(ms / tickIntervalMs(schedule));
}

/** The start of the next slot, strictly after `ms`. */
export function nextSlotStart(ms: number, schedule: Pick<Schedule, "tickMinutes">): number {
  return (slotOf(ms, schedule) + 1) * tickIntervalMs(schedule);
}

interface LocalTime {
  /** `YYYY-MM-DD` in the schedule's time zone. */
  readonly day: string;
  /** Minutes since midnight there. */
  readonly minutes: number;
}

function localTime(date: Date, timeZone: string): LocalTime {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((candidate) => candidate.type === type)?.value ?? "";
  return { day: `${part("year")}-${part("month")}-${part("day")}`, minutes: Number(part("hour")) * 60 + Number(part("minute")) };
}

/** `"07:00"` as minutes since midnight. The config has already checked the form. */
function minutesOf(clockTime: string): number {
  const [hours = "0", minutes = "0"] = clockTime.split(":");
  return Number(hours) * 60 + Number(minutes);
}

/** The day before `day`, both as `YYYY-MM-DD`. */
function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - 24 * 60 * MINUTE_MS).toISOString().slice(0, 10);
}

/** Whether `now` is in the quiet hours. A range that ends before it starts runs over midnight. */
export function inQuietHours(now: Date, schedule: Pick<Schedule, "timeZone" | "quietHours">): boolean {
  const { minutes } = localTime(now, schedule.timeZone);
  const start = minutesOf(schedule.quietHours.start);
  const end = minutesOf(schedule.quietHours.end);
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * Whether the tick at `now` is the first one at or after the end of the quiet hours (07:00 IST by
 * default), which is when the morning report is written. `previousTick` is the time of the tick
 * before this one. A late tick still counts: after an outage over 07:00 the first tick back is due.
 * With no earlier tick at all, the report is due only inside the first slot after the report time,
 * so a first start in the afternoon does not report on a night nobody watched.
 */
export function reportDue(now: Date, previousTick: Date | undefined, schedule: Schedule): boolean {
  const reportAt = minutesOf(schedule.quietHours.end);
  const local = localTime(now, schedule.timeZone);
  if (previousTick === undefined) {
    return local.minutes >= reportAt && local.minutes - reportAt < schedule.tickMinutes;
  }
  // The latest report time that has passed, as a day and a minute in the schedule's zone.
  const dueDay = local.minutes >= reportAt ? local.day : dayBefore(local.day);
  const previous = localTime(previousTick, schedule.timeZone);
  return previous.day < dueDay || (previous.day === dueDay && previous.minutes < reportAt);
}
