/**
 * `YYYY-MM-DD` day arithmetic for the plan calendar.
 *
 * `ContentPlanItem.scheduledFor` is a `@db.Date`: a wall-clock day in the site's timezone, not an
 * instant. That is why this file never touches `Date` in local time — it parses the day at UTC
 * midnight, does the arithmetic there (UTC has no DST, so a day is always 24h) and formats back.
 * `day-window.ts` is the counterpart for the *instants* the Overview windows over.
 */

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The day string of a date-shaped column, in the UTC space Prisma stores `@db.Date` in. */
export function dayOf(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export function atDay(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/**
 * `value` when it is a real day, `null` otherwise. The round trip is what rejects `2026-02-30`:
 * it matches the shape, and `Date` would silently roll it forward to March 2.
 */
export function parseDay(value: string): string | null {
  if (!DAY_PATTERN.test(value)) return null;
  const at = atDay(value);
  if (Number.isNaN(at.getTime())) return null;
  return dayOf(at) === value ? value : null;
}

export function addDays(day: string, days: number): string {
  return dayOf(new Date(atDay(day).getTime() + days * 24 * 60 * 60_000));
}

/** Monday-based week start, which is the calendar the site's timezone lives in. */
export function weekStart(day: string): string {
  const weekday = (atDay(day).getUTCDay() + 6) % 7;
  return addDays(day, -weekday);
}
