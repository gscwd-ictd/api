import { daysServedInMonth, monthlyLeaveEarning } from './leave-earning.util';

const earn = (creditDate: string, start: string | null, deducted = 0) => monthlyLeaveEarning(1.25, daysServedInMonth(creditDate, start), deducted);

describe('monthly leave earning (CSC MC 14 s.1999)', () => {
  it('Table I: whole month is 1.250 for any month length', () => {
    expect(earn('2026-02-28', null)).toBe(1.25);
    expect(earn('2026-01-31', '2020-05-04')).toBe(1.25);
    expect(earn('2026-02-28', '2026-02-01')).toBe(1.25);
    expect(earn('2026-04-30', '2026-04-01')).toBe(1.25);
  });
  it('Table II: first month by calendar days served, capped at 30', () => {
    expect(earn('2026-01-31', '2026-01-17')).toBe(0.625); // 15 days
    expect(earn('2026-04-30', '2026-04-16')).toBe(0.625); // 15 days
    expect(earn('2026-02-28', '2026-02-14')).toBe(0.625); // 15 days
    expect(earn('2026-12-31', '2026-12-15')).toBe(0.708); // 17 days
    expect(earn('2026-01-31', '2026-01-02')).toBe(1.25); // 30 days
    expect(earn('2026-02-28', '2026-02-02')).toBe(1.125); // 27 days
    expect(earn('2026-01-31', '2026-01-31')).toBe(0.042); // 1 day
  });
  it('starts after the month: nothing', () => {
    expect(earn('2026-01-31', '2026-02-02')).toBe(0);
  });
  it('Table III: LWOP days taken from the days served', () => {
    expect(earn('2026-03-31', null, 0.5)).toBe(1.229);
    expect(earn('2026-03-31', null, 15.5)).toBe(0.604);
    expect(earn('2026-03-31', null, 30)).toBe(0);
    expect(earn('2026-03-31', null, 31)).toBe(0);
    expect(earn('2026-12-31', '2026-12-15', 2)).toBe(0.625); // 17 - 2 = 15
  });
});
