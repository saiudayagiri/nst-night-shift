import { describe, expect, it } from "vitest";
import { parseConfig, type Schedule } from "../src/config.ts";
import { inQuietHours, nextSlotStart, reportDue, slotOf, tickIntervalMs } from "../src/schedule.ts";

const base = { clusters: [{ name: "pune", kubeconfig: "/secrets/pune.kubeconfig" }], urls: ["https://os.nstsdc.org"], repo: "nst-sdc/Open-Source-Tracker-NST" };

function schedule(extra: Record<string, unknown> = {}): Schedule {
  return parseConfig({ ...base, schedule: extra }).schedule;
}

/** A time given as IST wall clock, which is UTC + 5:30. */
function ist(day: string, time: string): Date {
  return new Date(`${day}T${time}:00.000+05:30`);
}

const defaults = schedule();

describe("tick slots", () => {
  it("are 30 minutes long by default and start on the hour and the half hour", () => {
    const noon = Date.parse("2026-12-18T12:00:00.000Z");

    expect(tickIntervalMs(defaults)).toBe(1_800_000);
    expect(slotOf(noon, defaults)).toBe(slotOf(noon + 29 * 60_000 + 59_999, defaults));
    expect(slotOf(noon + 30 * 60_000, defaults)).toBe(slotOf(noon, defaults) + 1);
    expect(new Date(nextSlotStart(noon + 12 * 60_000, defaults)).toISOString()).toBe("2026-12-18T12:30:00.000Z");
  });

  it("put the next start strictly after a time that is itself a start", () => {
    const noon = Date.parse("2026-12-18T12:00:00.000Z");

    expect(new Date(nextSlotStart(noon, defaults)).toISOString()).toBe("2026-12-18T12:30:00.000Z");
  });

  it("follow the configured interval", () => {
    const every20 = schedule({ tickMinutes: 20 });

    expect(tickIntervalMs(every20)).toBe(1_200_000);
    expect(new Date(nextSlotStart(Date.parse("2026-12-18T12:25:00.000Z"), every20)).toISOString()).toBe("2026-12-18T12:40:00.000Z");
  });
});

describe("inQuietHours", () => {
  it("is the night in IST by default: from 22:00 until 07:00", () => {
    expect(inQuietHours(ist("2026-12-22", "21:59"), defaults)).toBe(false);
    expect(inQuietHours(ist("2026-12-22", "22:00"), defaults)).toBe(true);
    expect(inQuietHours(ist("2026-12-23", "00:00"), defaults)).toBe(true);
    expect(inQuietHours(ist("2026-12-23", "06:59"), defaults)).toBe(true);
    expect(inQuietHours(ist("2026-12-23", "07:00"), defaults)).toBe(false);
    expect(inQuietHours(ist("2026-12-23", "13:00"), defaults)).toBe(false);
  });

  it("reads the hours in the configured time zone", () => {
    const utc = schedule({ timeZone: "UTC" });

    // 01:30 UTC is 07:00 IST.
    expect(inQuietHours(new Date("2026-12-23T01:30:00.000Z"), utc)).toBe(true);
    expect(inQuietHours(new Date("2026-12-23T01:30:00.000Z"), defaults)).toBe(false);
  });

  it("handles hours that do not cross midnight", () => {
    const siesta = schedule({ quietHours: { start: "13:00", end: "15:00" } });

    expect(inQuietHours(ist("2026-12-22", "12:59"), siesta)).toBe(false);
    expect(inQuietHours(ist("2026-12-22", "14:00"), siesta)).toBe(true);
    expect(inQuietHours(ist("2026-12-22", "15:00"), siesta)).toBe(false);
  });
});

describe("reportDue", () => {
  it("is true for the first tick at or after 07:00 IST and for no other", () => {
    const ticks = ["06:00", "06:30", "07:00", "07:30", "08:00"].map((time) => ist("2026-12-23", time));

    const due = ticks.map((tick, index) => reportDue(tick, index === 0 ? ist("2026-12-23", "05:30") : ticks[index - 1], defaults));

    expect(due).toEqual([false, false, true, false, false]);
  });

  it("is true once a day, night after night", () => {
    const due: string[] = [];
    let previous = ist("2026-12-21", "20:00");
    for (let minutes = 30; minutes <= 3 * 24 * 60; minutes += 30) {
      const tick = new Date(ist("2026-12-21", "20:00").getTime() + minutes * 60_000);
      if (reportDue(tick, previous, defaults)) {
        due.push(tick.toISOString());
      }
      previous = tick;
    }

    expect(due).toEqual([ist("2026-12-22", "07:00"), ist("2026-12-23", "07:00"), ist("2026-12-24", "07:00")].map((date) => date.toISOString()));
  });

  it("is true for a tick that starts a few seconds late", () => {
    expect(reportDue(new Date(ist("2026-12-23", "07:00").getTime() + 4000), ist("2026-12-23", "06:30"), defaults)).toBe(true);
  });

  it("is true for the first tick back after an outage over the report time", () => {
    expect(reportDue(ist("2026-12-23", "11:30"), ist("2026-12-23", "02:00"), defaults)).toBe(true);
    expect(reportDue(ist("2026-12-23", "12:00"), ist("2026-12-23", "11:30"), defaults)).toBe(false);
    // Down for more than a day: still one report, not two.
    expect(reportDue(ist("2026-12-23", "03:00"), ist("2026-12-21", "02:00"), defaults)).toBe(true);
    expect(reportDue(ist("2026-12-23", "03:30"), ist("2026-12-23", "03:00"), defaults)).toBe(false);
  });

  it("with no earlier tick, is true only inside the first slot after the report time", () => {
    expect(reportDue(ist("2026-12-23", "07:00"), undefined, defaults)).toBe(true);
    expect(reportDue(ist("2026-12-23", "07:29"), undefined, defaults)).toBe(true);
    expect(reportDue(ist("2026-12-23", "07:30"), undefined, defaults)).toBe(false);
    expect(reportDue(ist("2026-12-23", "15:00"), undefined, defaults)).toBe(false);
    expect(reportDue(ist("2026-12-23", "06:30"), undefined, defaults)).toBe(false);
  });

  it("follows the configured report time and time zone", () => {
    const sixUtc = schedule({ timeZone: "UTC", quietHours: { end: "06:00" } });

    expect(reportDue(new Date("2026-12-23T06:00:00.000Z"), new Date("2026-12-23T05:30:00.000Z"), sixUtc)).toBe(true);
    expect(reportDue(new Date("2026-12-23T01:30:00.000Z"), new Date("2026-12-23T01:00:00.000Z"), sixUtc)).toBe(false);
  });
});
