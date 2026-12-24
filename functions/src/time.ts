/* Time.

   Two different things live here and must not be confused:

   - An *instant* (when something happened) is stored and returned as an
     ISO 8601 string with an offset, in UTC: 2026-12-23T15:04:05.000Z.
   - A *local date* (the day of a gig) is a bare YYYY-MM-DD string. It is
     never parsed as UTC, because "2027-06-14" in New York is not the
     same instant as "2027-06-14" in UTC and a gig must not slide a day. */

export const OWNER_TIMEZONE = "America/New_York";

export type Instant = string;   // ISO 8601 with offset
export type LocalDate = string; // YYYY-MM-DD

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isLocalDate(v: unknown): v is LocalDate {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  // Reject the 31st of a 30-day month and the like.
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

export function isInstant(v: unknown): v is Instant {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

export function toInstant(d: Date = new Date()): Instant {
  return d.toISOString();
}

/** Today where Rohan is, not where the server is. */
export function todayLocal(now: Date = new Date(), timeZone = OWNER_TIMEZONE): LocalDate {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find(p => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function addDaysLocal(date: LocalDate, days: number): LocalDate {
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return next.toISOString().slice(0, 10);
}

export function daysBetweenLocal(from: LocalDate, to: LocalDate): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/** Minutes since midnight, for comparing times on the same local day. */
export function minutesOfDay(hhmm: string): number | null {
  if (!HHMM.test(hhmm)) return null;
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** How many days ago an instant was, relative to now. */
export function ageInDays(instant: Instant | undefined | null, now: Date = new Date()): number | null {
  if (!instant) return null;
  const t = Date.parse(instant);
  if (Number.isNaN(t)) return null;
  return Math.floor((now.getTime() - t) / 86400000);
}

/** Where Rohan's clock stands at an instant: his date, and minutes past midnight. */
export function localParts(instant: Instant, timeZone = OWNER_TIMEZONE): { date: LocalDate; minutes: number } | null {
  const t = Date.parse(instant);
  if (Number.isNaN(t)) return null;
  const at = new Date(t);
  const hm = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  return { date: todayLocal(at, timeZone), minutes: minutesOfDay(hm) ?? 0 };
}

/** What is wrong with a gig's dates and times, if anything. A set that
    ends "before" it starts runs past midnight, which is normal for a
    wedding; one that would run past noon the next day is a typo. */
export function dateProblem(date: LocalDate, endDate?: LocalDate | null, start?: string, end?: string): { field: string; message: string } | null {
  if (endDate && endDate < date) return { field: "end_date", message: "end_date must not be before date" };
  const s = start ? minutesOfDay(start) : null, e = end ? minutesOfDay(end) : null;
  if (e != null && s == null) return null;
  if (s == null || e == null || (endDate && endDate > date)) return null;
  if (e === s) return { field: "end_time", message: "end_time must be after start_time" };
  if (e < s && e + 1440 - s > 12 * 60) {
    return { field: "end_time", message: "end_time must be after start_time (or in the early hours of the next morning)" };
  }
  return null;
}
