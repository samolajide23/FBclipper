export const CLIP_SCHEDULE_INTERVAL_MS = 2 * 60 * 1000;
export const CLIP_SCHEDULE_START_DELAY_MS = 5 * 60 * 1000;

export function createSameDayClipSchedule(startAt: Date, count: number): Date[] {
  if (!Number.isFinite(startAt.getTime()) || !Number.isInteger(count) || count < 1) {
    throw new Error("A valid start time and clip count are required.");
  }

  const schedule = Array.from(
    { length: count },
    (_, index) => new Date(startAt.getTime() + index * CLIP_SCHEDULE_INTERVAL_MS),
  );
  const startDay = `${startAt.getFullYear()}-${startAt.getMonth()}-${startAt.getDate()}`;
  if (schedule.some((when) =>
    `${when.getFullYear()}-${when.getMonth()}-${when.getDate()}` !== startDay
  )) {
    throw new Error("All clips must fit on the selected day.");
  }

  return schedule;
}
