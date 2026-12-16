import dayjs = require('dayjs');

/**
 * Monthly VL / SL earning (CSC MC No. 14, s. 1999, Sec. 27).
 * - Table I (monthly basis): served the whole calendar month -> the full monthly credit (1.250), whatever the month's length.
 * - Table II (daily basis): first month of a new Permanent / Casual employee who started after the 1st
 *   -> calendar days served (start date to month end), at most 30, x 1.250 / 30, rounded to 3 decimals (15 days = 0.625).
 *   Days served of 30 or more (e.g. Jan 2 - Jan 31) count as the full 1.250.
 * - Table III: LWOP / rehabilitation days (counted in the month HR approved them) are taken from the days served,
 *   then the same daily rate, rounded to 3 decimals (0.5 day LWOP = 1.229).
 */
export const DAYS_PER_MONTH = 30;

/** calendar days served in the month of `creditDate`, starting `serviceStart` (null/before the month = whole month) */
export function daysServedInMonth(creditDate: string | Date, serviceStart?: string | Date | null): { days: number; wholeMonth: boolean } {
  const monthStart = dayjs(creditDate).startOf('month');
  const monthEnd = dayjs(creditDate).endOf('month').startOf('day');
  const start = serviceStart ? dayjs(serviceStart).startOf('day') : null;
  if (!start || !start.isAfter(monthStart)) return { days: monthEnd.date(), wholeMonth: true };
  if (start.isAfter(monthEnd)) return { days: 0, wholeMonth: false };
  return { days: monthEnd.diff(start, 'day') + 1, wholeMonth: false };
}

/** VL or SL credit for the month (monthlyCredit is 1.25 from leave_benefits) */
export function monthlyLeaveEarning(monthlyCredit: number, served: { days: number; wholeMonth: boolean }, deductedDays = 0): number {
  if (served.wholeMonth && deductedDays <= 0) return monthlyCredit;
  const days = Math.max(0, Math.min(served.wholeMonth ? DAYS_PER_MONTH : served.days, DAYS_PER_MONTH) - deductedDays);
  return Math.round(((days * monthlyCredit) / DAYS_PER_MONTH) * 1000) / 1000;
}
