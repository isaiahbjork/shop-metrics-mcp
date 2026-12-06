/** Calendar dates as 'YYYY-MM-DD' strings. All arithmetic is in UTC so no timezone can shift a day. */

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(s: string): boolean {
  const m = ISO_DATE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  return d.getUTCFullYear() === +m[1]! && d.getUTCMonth() === +m[2]! - 1 && d.getUTCDate() === +m[3]!;
}

export function toDate(iso: string): Date {
  if (!isIsoDate(iso)) throw new Error(`Not a valid date: '${iso}' (expected YYYY-MM-DD).`);
  return new Date(`${iso}T00:00:00Z`);
}

export function fromDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(iso: string, n: number): string {
  return fromDate(new Date(toDate(iso).getTime() + n * DAY_MS));
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toDate(to).getTime() - toDate(from).getTime()) / DAY_MS);
}

/** ISO weekday: Monday = 1 ... Sunday = 7. */
export function isoWeekday(iso: string): number {
  return toDate(iso).getUTCDay() || 7;
}

export function startOfIsoWeek(iso: string): string {
  return addDays(iso, 1 - isoWeekday(iso));
}

/** Monday of ISO week `week` in ISO year `year`. */
export function isoWeekStart(year: number, week: number): string {
  const jan4 = `${year}-01-04`;
  return addDays(startOfIsoWeek(jan4), (week - 1) * 7);
}

export function isoWeekOf(iso: string): { year: number; week: number } {
  const thursday = addDays(iso, 4 - isoWeekday(iso));
  const year = +thursday.slice(0, 4);
  return { year, week: Math.floor(daysBetween(isoWeekStart(year, 1), thursday) / 7) + 1 };
}

export function isoWeeksInYear(year: number): number {
  return isoWeekOf(`${year}-12-28`).week;
}

export function isoWeekLabel(iso: string): string {
  const { year, week } = isoWeekOf(iso);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export function addMonths(iso: string, n: number): string {
  const d = toDate(iso);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return fromDate(target);
}

export function startOfMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}
