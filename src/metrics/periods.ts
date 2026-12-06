/**
 * Period expressions the model (or a person) can ask for, resolved to concrete
 * half-open date windows [start, end). "Today" is the warehouse's as-of date,
 * normally the last day with data, so answers don't drift with the wall clock.
 */
import {
  addDays,
  addMonths,
  daysBetween,
  isIsoDate,
  isoWeekLabel,
  isoWeekStart,
  isoWeeksInYear,
  startOfIsoWeek,
  startOfMonth,
} from '../dates.js';

export type Unit = 'day' | 'week' | 'month' | 'quarter' | 'year' | 'range';

export interface Period {
  /** Inclusive. */
  start: string;
  /** Exclusive. */
  end: string;
  label: string;
  unit: Unit;
  /** True for "to date" periods, which stop at the as-of date. */
  toDate: boolean;
}

export type CompareTo = 'previous_period' | 'same_period_last_year' | 'none';

export const PERIOD_HELP =
  "Calendar: '2026-11-16' (day), '2026-W47' (ISO week), '2026-11' (month), '2026-Q3', '2026'. " +
  "Range: '2026-10-01..2026-10-31' (inclusive). " +
  "Relative to the latest data: 'yesterday', 'last_week', 'this_week', 'last_month', 'this_month', " +
  "'last_quarter', 'this_quarter', 'last_year', 'this_year', 'last_7_days', 'last_28_days', 'last_12_weeks' " +
  '(any N days or weeks; weeks are complete Monday-Sunday weeks).';

export class PeriodError extends Error {}

const quarterStart = (year: number, q: number) => `${year}-${String((q - 1) * 3 + 1).padStart(2, '0')}-01`;

export function week(start: string, toDate = false, asOf?: string): Period {
  return { start, end: toDate && asOf ? addDays(asOf, 1) : addDays(start, 7), label: isoWeekLabel(start), unit: 'week', toDate };
}

export function month(start: string, toDate = false, asOf?: string): Period {
  return { start, end: toDate && asOf ? addDays(asOf, 1) : addMonths(start, 1), label: start.slice(0, 7), unit: 'month', toDate };
}

function quarter(year: number, q: number, toDate = false, asOf?: string): Period {
  const start = quarterStart(year, q);
  return { start, end: toDate && asOf ? addDays(asOf, 1) : addMonths(start, 3), label: `${year}-Q${q}`, unit: 'quarter', toDate };
}

function year(y: number, toDate = false, asOf?: string): Period {
  return { start: `${y}-01-01`, end: toDate && asOf ? addDays(asOf, 1) : `${y + 1}-01-01`, label: String(y), unit: 'year', toDate };
}

function range(start: string, endInclusive: string, label?: string): Period {
  return { start, end: addDays(endInclusive, 1), label: label ?? `${start}..${endInclusive}`, unit: 'range', toDate: false };
}

export function resolvePeriod(expr: string, asOf: string): Period {
  const e = expr.trim().toLowerCase();
  let m: RegExpExecArray | null;

  if (isIsoDate(e)) return { start: e, end: addDays(e, 1), label: e, unit: 'day', toDate: false };
  if ((m = /^(\d{4})-w(\d{1,2})$/.exec(e))) {
    const [y, w] = [+m[1]!, +m[2]!];
    if (w < 1 || w > isoWeeksInYear(y)) throw new PeriodError(`'${expr}': ${y} has ISO weeks 1-${isoWeeksInYear(y)}.`);
    return week(isoWeekStart(y, w));
  }
  if ((m = /^(\d{4})-(\d{2})$/.exec(e))) {
    if (+m[2]! < 1 || +m[2]! > 12) throw new PeriodError(`'${expr}': month must be 01-12.`);
    return month(`${e}-01`);
  }
  if ((m = /^(\d{4})-q([1-4])$/.exec(e))) return quarter(+m[1]!, +m[2]!);
  if ((m = /^(\d{4})$/.exec(e))) return year(+m[1]!);
  if ((m = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(e))) {
    const [a, b] = [m[1]!, m[2]!];
    if (!isIsoDate(a) || !isIsoDate(b)) throw new PeriodError(`'${expr}': both ends must be real dates.`);
    if (b < a) throw new PeriodError(`'${expr}': the range ends before it starts.`);
    return range(a, b);
  }
  if ((m = /^last_(\d{1,3})_days$/.exec(e))) {
    const n = +m[1]!;
    if (n < 1) throw new PeriodError(`'${expr}': N must be at least 1.`);
    return range(addDays(asOf, 1 - n), asOf, e);
  }
  if ((m = /^last_(\d{1,2})_weeks$/.exec(e))) {
    const n = +m[1]!;
    if (n < 1) throw new PeriodError(`'${expr}': N must be at least 1.`);
    const end = lastCompleteWeekEnd(asOf);
    return range(addDays(end, -7 * n), addDays(end, -1), e);
  }

  const q = Math.floor((+asOf.slice(5, 7) - 1) / 3) + 1;
  const y = +asOf.slice(0, 4);
  switch (e) {
    case 'today':
      return { start: asOf, end: addDays(asOf, 1), label: asOf, unit: 'day', toDate: false };
    case 'yesterday': {
      const d = addDays(asOf, -1);
      return { start: d, end: asOf, label: d, unit: 'day', toDate: false };
    }
    case 'last_week':
      return week(addDays(lastCompleteWeekEnd(asOf), -7));
    case 'this_week':
      return week(startOfIsoWeek(asOf), true, asOf);
    case 'last_month':
      return month(addMonths(startOfMonth(asOf), -1));
    case 'this_month':
      return month(startOfMonth(asOf), true, asOf);
    case 'last_quarter':
      return q === 1 ? quarter(y - 1, 4) : quarter(y, q - 1);
    case 'this_quarter':
      return quarter(y, q, true, asOf);
    case 'last_year':
      return year(y - 1);
    case 'this_year':
      return year(y, true, asOf);
  }
  throw new PeriodError(`Unknown period '${expr}'. ${PERIOD_HELP}`);
}

/** Exclusive end (a Monday) of the last Monday-Sunday week that is complete on the as-of date. */
function lastCompleteWeekEnd(asOf: string): string {
  const monday = startOfIsoWeek(asOf);
  return addDays(asOf, 1) === addDays(monday, 7) ? addDays(monday, 7) : monday;
}

/**
 * The window to compare against. Calendar periods step back one unit (October
 * against September, W47 against W46), or a year; to-date periods compare the
 * same elapsed days; day and week based periods go back 364 days for last
 * year, so Mondays line up with Mondays.
 */
export function comparePeriod(p: Period, compareTo: CompareTo): Period | null {
  if (compareTo === 'none') return null;
  const length = daysBetween(p.start, p.end);
  const months = p.unit === 'month' ? 1 : p.unit === 'quarter' ? 3 : p.unit === 'year' ? 12 : 0;

  if (months) {
    // Calendar units: the previous month/quarter/year, or the same one last year. A to-date
    // period keeps its number of days, clamped so it never runs into the next unit.
    const start = addMonths(p.start, compareTo === 'same_period_last_year' ? -12 : -months);
    const unitEnd = addMonths(start, months);
    if (!p.toDate) return { ...p, start, end: unitEnd, label: relabel(p, start) };
    const end = addDays(start, length) < unitEnd ? addDays(start, length) : unitEnd;
    return { ...p, start, end, label: `${relabel(p, start)}${end < unitEnd ? ' (same days)' : ''}` };
  }

  // Days, weeks and ranges step back by whole weeks, so Mondays line up with Mondays:
  // one period length for previous_period (a week for a to-date week), 364 days for last year.
  const back = compareTo === 'same_period_last_year' ? 364 : p.unit === 'week' ? 7 : length;
  const start = addDays(p.start, -back);
  const end = addDays(start, length);
  const label =
    p.unit === 'week' ? `${isoWeekLabel(start)}${p.toDate ? ' (same days)' : ''}` : p.unit === 'day' ? start : rangeLabel(start, end);
  return { ...p, start, end, label };
}

function relabel(p: Period, start: string): string {
  if (p.unit === 'month') return start.slice(0, 7);
  if (p.unit === 'quarter') return `${start.slice(0, 4)}-Q${Math.floor((+start.slice(5, 7) - 1) / 3) + 1}`;
  return start.slice(0, 4);
}

function rangeLabel(start: string, endExclusive: string): string {
  return `${start}..${addDays(endExclusive, -1)}`;
}
