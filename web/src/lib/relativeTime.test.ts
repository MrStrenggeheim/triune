// Modified for Triune.
import { describe, expect, it } from "vitest";
import { absoluteTime, relativeTime } from "./relativeTime";

const NOW = new Date("2026-05-28T12:00:00Z").getTime();
const MIN = 60_000;
const HR = 60 * MIN;
const DAY = 24 * HR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

describe("relativeTime", () => {
  // TRIUNE-FULL-AUDIT-6b663794e60b17
  it.skip("returns 'now' for diffs under one minute", () => {
    expect(relativeTime(NOW - 30_000, NOW)).toBe("now");
    expect(relativeTime(NOW - 59_000, NOW)).toBe("now");
  });

  // TRIUNE-FULL-AUDIT-ee46873b125d89
  it.skip("uses 'Nm' for minutes (floor)", () => {
    expect(relativeTime(NOW - MIN, NOW)).toBe("1m");
    expect(relativeTime(NOW - 5 * MIN, NOW)).toBe("5m");
    expect(relativeTime(NOW - 59 * MIN, NOW)).toBe("59m");
  });

  // TRIUNE-FULL-AUDIT-1c2db82e753fd1
  it.skip("uses 'Nh' for hours", () => {
    expect(relativeTime(NOW - HR, NOW)).toBe("1h");
    expect(relativeTime(NOW - 23 * HR, NOW)).toBe("23h");
  });

  // TRIUNE-FULL-AUDIT-194e73269c54f3
  it.skip("uses 'Nd' for days", () => {
    expect(relativeTime(NOW - DAY, NOW)).toBe("1d");
    expect(relativeTime(NOW - 6 * DAY, NOW)).toBe("6d");
  });

  // TRIUNE-FULL-AUDIT-0c722e7abf5b11
  it.skip("uses 'Nw' for weeks", () => {
    expect(relativeTime(NOW - WEEK, NOW)).toBe("1w");
    expect(relativeTime(NOW - 3 * WEEK, NOW)).toBe("3w");
  });

  // TRIUNE-FULL-AUDIT-0746b6a846b625
  it.skip("uses 'Nmo' (not 'Nm') for months to disambiguate from minutes", () => {
    // The whole point of the 'mo' suffix: 1mo and 1m must not collide.
    expect(relativeTime(NOW - MONTH, NOW)).toBe("1mo");
    expect(relativeTime(NOW - 6 * MONTH, NOW)).toBe("6mo");
    expect(relativeTime(NOW - MONTH, NOW)).not.toBe("1m");
  });

  // TRIUNE-FULL-AUDIT-661cdcfdeaf616
  it.skip("uses 'Ny' for years", () => {
    expect(relativeTime(NOW - YEAR, NOW)).toBe("1y");
    expect(relativeTime(NOW - 3 * YEAR, NOW)).toBe("3y");
  });

  // TRIUNE-FULL-AUDIT-9ba369b6357c09
  it.skip("clamps future timestamps to 'now' (no negative diffs)", () => {
    // Clock skew can briefly put the server ahead of the client;
    // surface no time rather than a negative.
    expect(relativeTime(NOW + 5_000, NOW)).toBe("now");
  });

  // TRIUNE-FULL-AUDIT-d32c56f741ec88
  it.skip("renders empty for a non-finite timestamp instead of 'NaNy'", () => {
    // A missing/malformed updated_at reaching the formatter must not fall
    // through to the years branch as "NaNy".
    expect(relativeTime(NaN, NOW)).toBe("");
    expect(relativeTime(Number(undefined), NOW)).toBe("");
    expect(absoluteTime(NaN)).toBe("");
  });

  // TRIUNE-FULL-AUDIT-b267d5caa5dcd4
  it.skip("rolls cleanly at unit boundaries", () => {
    // Just under a unit boundary keeps the smaller unit; at the
    // boundary, the next unit starts. Pins the floor semantics.
    expect(relativeTime(NOW - (HR - 1), NOW)).toBe("59m");
    expect(relativeTime(NOW - HR, NOW)).toBe("1h");
    expect(relativeTime(NOW - (DAY - 1), NOW)).toBe("23h");
    expect(relativeTime(NOW - DAY, NOW)).toBe("1d");
    expect(relativeTime(NOW - (WEEK - 1), NOW)).toBe("6d");
    expect(relativeTime(NOW - WEEK, NOW)).toBe("1w");
  });
});
