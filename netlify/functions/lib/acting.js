// Who is acting as CIC right now: the staff assigned "In charge" on a working day, from 15:00 on the
// previous working day until the end of the session they are in charge of (AM 13:00, PM/DAY 16:30).
// Sunday's in charge starts from the moment that assignment was recorded (if before Thursday 15:00), so they
// can make or fix the schedule on Thursday and the weekend, and ends with the Sunday shift at 16:30
// (if they are in charge on Monday too, the normal rule carries them on from Sunday 15:00).
const { query } = require('./db');

const SESSION_END = { AM: '13:00', PM: '16:30', DAY: '16:30' };
const FROM_TIME = '15:00';
const isWorkday = (iso) => { const d = new Date(iso + 'T12:00:00Z').getUTCDay(); return d !== 5 && d !== 6; };
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const prevWorkday = (iso) => { let d = addDays(iso, -1); while (!isWorkday(d)) d = addDays(d, -1); return d; };
const riyadh = (now) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};

const isSunday = (iso) => new Date(iso + 'T12:00:00Z').getUTCDay() === 0;

// rows: [{ staff_id, work_date 'YYYY-MM-DD', session_code, recorded_at? 'YYYY-MM-DD HH:MI' }] -> Set of staff ids acting now
function actingFrom(rows, now) {
  const stamp = riyadh(now);
  const ids = new Set();
  const end = new Map();     // staff|date -> latest session end that day
  for (const r of rows) {
    if (isSunday(r.work_date)) {
      const std = `${prevWorkday(r.work_date)} ${FROM_TIME}`;
      const from = r.recorded_at && r.recorded_at < std ? r.recorded_at : std;   // from when assigned (or Thu 15:00 rule)
      if (stamp >= from && stamp < `${r.work_date} 16:30`) ids.add(Number(r.staff_id));   // to the end of the Sunday shift
    }
    const k = `${r.staff_id}|${r.work_date}`;
    const e = SESSION_END[r.session_code] || '16:30';
    if (!end.has(k) || end.get(k) < e) end.set(k, e);
  }
  for (const [k, e] of end) {
    const [sid, date] = k.split('|');
    const start = `${prevWorkday(date)} ${FROM_TIME}`;
    if (stamp >= start && stamp < `${date} ${e}`) ids.add(Number(sid));
  }
  return ids;
}

// In-charge rows from 6 days back (this week's Sunday) up to 4 days ahead (covers a Thursday -> Sunday weekend).
async function actingStaff(now = new Date(), staffId = null) {
  const today = riyadh(now).slice(0, 10);
  const rows = await query(`
    SELECT staff_id, TO_CHAR(work_date, 'YYYY-MM-DD') AS work_date, session_code,
           TO_CHAR(recorded_at_riyadh, 'YYYY-MM-DD HH24:MI') AS recorded_at
      FROM v_assignments_current
     WHERE type_code = 'IN_CHARGE'
       AND work_date BETWEEN TO_DATE(:d, 'YYYY-MM-DD') - 6 AND TO_DATE(:d, 'YYYY-MM-DD') + 4
       AND (:sid IS NULL OR staff_id = :sid)`, { d: today, sid: staffId });
  return actingFrom(rows, now);
}

module.exports = { actingStaff, actingFrom, prevWorkday };
