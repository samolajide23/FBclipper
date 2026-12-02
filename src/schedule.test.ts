import { describe, expect, it } from "vitest";
import { createSameDayClipSchedule } from "./schedule";

describe("createSameDayClipSchedule", () => {
  it("spaces clips two minutes apart", () => {
    const start = new Date(2026, 11, 2, 18, 30);
    const schedule = createSameDayClipSchedule(start, 3);

    expect(schedule.map((when) => when.getTime())).toEqual([
      start.getTime(),
      start.getTime() + 2 * 60 * 1000,
      start.getTime() + 4 * 60 * 1000,
    ]);
  });

  it("rejects a schedule that would spill into the next day", () => {
    const start = new Date(2026, 11, 2, 23, 58);

    expect(() => createSameDayClipSchedule(start, 2)).toThrow(
      "All clips must fit on the selected day.",
    );
  });
});
