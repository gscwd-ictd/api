/**
 * Time log correction checks (same rules as the Employee Portal form):
 * - the logs must follow each other: time in, lunch out, lunch in, time out;
 * - a night-shift schedule (shift 'night' or a time out earlier than the time in) may pass midnight once,
 *   e.g. time in 7:00 PM and time out 4:00 AM the next day; a day-shift schedule may not;
 * - the corrected day must have at least TLC_MIN_WORKED_MINUTES of work (default 60), so a 6:59 AM in and 7:00 AM out is refused.
 */
export type TlcSchedule = { timeIn?: string | null; timeOut?: string | null; shift?: string | null } | null | undefined;
export type TlcLogs = { timeIn?: string | null; lunchOut?: string | null; lunchIn?: string | null; timeOut?: string | null };

const toMinutes = (t?: string | null) => {
  if (!t) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const fmt = (min: number) => {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const hours = h ? `${h} hour${h === 1 ? '' : 's'}` : '';
  const minutes = m || !h ? `${m} minute${m === 1 ? '' : 's'}` : '';
  return [hours, minutes].filter(Boolean).join(' ');
};

export const isNightSchedule = (schedule: TlcSchedule) => {
  if (!schedule) return false;
  if (schedule.shift === 'night') return true;
  const i = toMinutes(schedule.timeIn);
  const o = toMinutes(schedule.timeOut);
  return i !== null && o !== null && o < i;
};

export function checkTimeLogCorrection(logs: TlcLogs, schedule: TlcSchedule, minWorkedMinutes = Number(process.env.TLC_MIN_WORKED_MINUTES ?? 60)) {
  const night = isNightSchedule(schedule);
  const labels: [keyof TlcLogs, string][] = [
    ['timeIn', 'Time in'],
    ['lunchOut', 'Lunch out'],
    ['lunchIn', 'Lunch in'],
    ['timeOut', 'Time out'],
  ];
  const abs: Partial<Record<keyof TlcLogs, number>> = {};
  let prev: { key: keyof TlcLogs; label: string; value: number } | null = null;
  let crossed = false;
  for (const [key, label] of labels) {
    let v = toMinutes(logs[key]);
    if (v === null) continue;
    if (prev && v <= prev.value - (crossed ? 1440 : 0)) {
      if (night && !crossed) {
        crossed = true;
      } else
        return {
          error: night
            ? `${label} must be after ${prev.label.toLowerCase()}.`
            : `${label} must be after ${prev.label.toLowerCase()}. Your schedule ends on the same day; only night-shift schedules can pass midnight.`,
        };
    }
    if (crossed) v += 1440;
    abs[key] = v;
    prev = { key, label, value: v };
  }

  let workedMinutes: number | null = null;
  if (abs.timeIn !== undefined && abs.timeOut !== undefined) {
    workedMinutes = abs.timeOut - abs.timeIn;
    if (abs.lunchOut !== undefined && abs.lunchIn !== undefined) workedMinutes -= abs.lunchIn - abs.lunchOut;
    if (workedMinutes < minWorkedMinutes)
      return {
        error: `The corrected logs give only ${fmt(Math.max(workedMinutes, 0))} of work. A time log correction must cover at least ${fmt(
          minWorkedMinutes
        )}. Please check the time in and time out.`,
        workedMinutes,
        crossesMidnight: crossed,
      };
  }
  return { error: null as string | null, workedMinutes, crossesMidnight: crossed };
}
