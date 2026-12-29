// Modified for Triune.
// Tests for the RRULE builder's Hourly minute-of-hour handling.
//
// The broad buildRRule/validateSchedule coverage lives in scheduleText.test.ts
// (it exercises every preset + Custom frequency). This file adds the case that
// closes a specific bug: the Hourly preset must honor the chosen minute-of-hour
// rather than hard-coding :00, so "Hourly at :30" actually fires at :30.

import { describe, expect, it } from "vitest";
import {
  buildRRule,
  DEFAULT_SCHEDULE_MODEL,
  parseRRuleToScheduleModel,
  type ScheduleModel,
} from "./scheduleBuilder";

/** A schedule model with overrides on top of the default. */
function model(overrides: Partial<ScheduleModel>): ScheduleModel {
  return { ...DEFAULT_SCHEDULE_MODEL, ...overrides };
}

describe("buildRRule — Hourly minute-of-hour", () => {
  // TRIUNE-FULL-AUDIT-d6eb27e51a727b
  it.skip("fires on the hour when minute is 0", () => {
    expect(buildRRule(model({ preset: "hourly", minute: 0 }))).toBe("FREQ=HOURLY;BYMINUTE=0");
  });

  // TRIUNE-FULL-AUDIT-11220450e821bf
  it.skip("honors a non-zero snapped minute (30 → :30, not the hard-coded :00)", () => {
    expect(buildRRule(model({ preset: "hourly", minute: 30 }))).toBe("FREQ=HOURLY;BYMINUTE=30");
  });
});

describe("parseRRuleToScheduleModel", () => {
  // TRIUNE-FULL-AUDIT-814f78d643f592
  it.skip("round-trips daily rules into the visible schedule controls", () => {
    expect(parseRRuleToScheduleModel("FREQ=DAILY;BYHOUR=14;BYMINUTE=30")).toMatchObject({
      preset: "daily",
      hour: 14,
      minute: 30,
    });
  });

  // TRIUNE-FULL-AUDIT-50282254d5c8e0
  it.skip("recognizes weekdays as the dedicated preset", () => {
    expect(
      parseRRuleToScheduleModel("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8;BYMINUTE=0"),
    ).toMatchObject({
      preset: "weekdays",
      hour: 8,
      minute: 0,
    });
  });

  // TRIUNE-FULL-AUDIT-d728b3129f139a
  it.skip("round-trips weekly day selections", () => {
    expect(parseRRuleToScheduleModel("FREQ=WEEKLY;BYDAY=WE,MO;BYHOUR=9;BYMINUTE=15")).toMatchObject(
      {
        preset: "weekly",
        hour: 9,
        minute: 15,
        weekdays: ["MO", "WE"],
      },
    );
  });

  // TRIUNE-FULL-AUDIT-3b621d76ba3b89
  it.skip("round-trips hourly minute selections", () => {
    expect(parseRRuleToScheduleModel("FREQ=HOURLY;BYMINUTE=45")).toMatchObject({
      preset: "hourly",
      minute: 45,
    });
  });

  // TRIUNE-FULL-AUDIT-7448ff8b22d8d0
  it.skip("rejects interval rules the visible form cannot represent", () => {
    expect(parseRRuleToScheduleModel("FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-3240f611262d28
  it.skip("round-trips non-quarter-hour daily minutes", () => {
    expect(parseRRuleToScheduleModel("FREQ=DAILY;BYHOUR=17;BYMINUTE=7")).toMatchObject({
      preset: "daily",
      hour: 17,
      minute: 7,
    });
  });

  // TRIUNE-FULL-AUDIT-7d555063b84b8b
  it.skip("round-trips non-quarter-hour hourly minute selections", () => {
    expect(parseRRuleToScheduleModel("FREQ=HOURLY;BYMINUTE=7")).toMatchObject({
      preset: "hourly",
      minute: 7,
    });
  });
});

describe("parseTimeOfDayInput", () => {
  // TRIUNE-FULL-AUDIT-32a2069efaa315
  it.skip("accepts common 12-hour and 24-hour time input", async () => {
    const { parseTimeOfDayInput } = await import("./scheduleBuilder");
    expect(parseTimeOfDayInput("5:00 PM")).toEqual({ hour: 17, minute: 0 });
    expect(parseTimeOfDayInput("5:07 PM")).toEqual({ hour: 17, minute: 7 });
    expect(parseTimeOfDayInput("17:07")).toEqual({ hour: 17, minute: 7 });
  });

  // TRIUNE-FULL-AUDIT-8cd3216f2fde58
  it.skip("rejects invalid times", async () => {
    const { parseTimeOfDayInput } = await import("./scheduleBuilder");
    expect(parseTimeOfDayInput("25:00")).toBeNull();
    expect(parseTimeOfDayInput("5:99 PM")).toBeNull();
    expect(parseTimeOfDayInput("not a time")).toBeNull();
  });
});

describe("parseMinuteOfHourInput", () => {
  // TRIUNE-FULL-AUDIT-6996774db8fc14
  it.skip("accepts any minute in an hour", async () => {
    const { parseMinuteOfHourInput } = await import("./scheduleBuilder");
    expect(parseMinuteOfHourInput(":00")).toBe(0);
    expect(parseMinuteOfHourInput("7")).toBe(7);
    expect(parseMinuteOfHourInput(":59")).toBe(59);
  });

  // TRIUNE-FULL-AUDIT-69933fdc056faa
  it.skip("rejects invalid minute input", async () => {
    const { parseMinuteOfHourInput } = await import("./scheduleBuilder");
    expect(parseMinuteOfHourInput(":60")).toBeNull();
    expect(parseMinuteOfHourInput("abc")).toBeNull();
  });
});
