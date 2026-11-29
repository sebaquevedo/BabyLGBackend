/**
 * Day arithmetic for a site's own timezone.
 *
 * A site has a `timezone` and the API speaks of days (`YYYY-MM-DD`): the Overview asks "what
 * happened that day" and the plan calendar "what is scheduled those days". Both need the same two
 * conversions — an instant to the wall-clock day a human would name, and a named day back to the
 * UTC window it covers — so they live here instead of being restated per service.
 */

/** `en-CA` formats as YYYY-MM-DD, which is the wire format the day stepper posts back. */
export function isoDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** Offset of `timeZone` at a given instant, in milliseconds, read from the ICU data. */
export function zoneOffsetMs(at: Date, timeZone: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value;

  const match = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name ?? '');
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * ((Number(match[2]) * 60 + Number(match[3] ?? 0)) * 60_000);
}

/**
 * UTC window for a calendar day in `timeZone`. Used to answer "what happened that day" without
 * storing a per-site day column: the day is a view, the instants are the data.
 *
 * Note this maps a *named day* to the instants of that day. A column already stored as a plain
 * day (`@db.Date`, like `ContentPlanItem.scheduledFor`) is not an instant and must not be
 * narrowed through this window — that is what `plan-day.ts` is for.
 */
export function dayWindow(day: string, timeZone: string): { start: Date; end: Date } {
  const midnightUtc = new Date(`${day}T00:00:00.000Z`);
  const start = new Date(midnightUtc.getTime() - zoneOffsetMs(midnightUtc, timeZone));
  return { start, end: new Date(start.getTime() + 24 * 60 * 60_000) };
}
