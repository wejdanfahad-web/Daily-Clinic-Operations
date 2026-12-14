// Who is acting as CIC right now: the staff assigned "In charge", only during what they are in charge of:
//   AM only 07:00-12:00 · PM only 12:00-16:30 · whole day (AM + PM, or DAY) 07:00-16:30, on that day.
// Whole-day Sunday is the exception: it starts on Thursday 07:00 (or later, when the assignment was made)
// so they can make or fix the schedule on Thursday and the weekend, and ends Sunday 16:30.
const { query } = require('./db');

const WINDOW = { AM: ['07:00', '12:00'], PM: ['12:00', '16:30'], DAY: ['07:00', '16:30'] };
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
  const days = new Map();    // staff|date -> { sessions, recorded }
  for (const r of rows) {
    const k = `${r.staff_id}|${r.work_date}`;
    const d = days.get(k) || { sessions: new Set(), recorded: null };
    d.sessions.add(r.session_code);
    if (r.recorded_at && (!d.recorded || r.recorded_at > d.recorded)) d.recorded = r.recorded_at;   // whole day once the last half was added
    days.set(k, d);
  }
  const ids = new Set();
  for (const [k, d] of days) {
    const [sid, date] = k.split('|');
    const whole = d.sessions.has('DAY') || (d.sessions.has('AM') && d.sessions.has('PM'));
    const wins = whole ? [WINDOW.DAY] : [...d.sessions].map((x) => WINDOW[x]).filter(Boolean);
    for (const [a, b] of wins) {
      let from = `${date} ${a}`;
      if (whole && isSunday(date)) {
        from = `${prevWorkday(date)} 07:00`;                         // Thursday
        if (d.recorded && d.recorded > from) from = d.recorded;     // or from when they were assigned
      }
      if (stamp >= from && stamp < `${date} ${b}`) ids.add(Number(sid));
    }
  }
  return ids;
}

// In-charge rows from today up to 4 days ahead (covers a Thursday -> Sunday weekend).
async function actingStaff(now = new Date(), staffId = null) {
  const today = riyadh(now).slice(0, 10);
  const rows = await query(`
    SELECT staff_id, TO_CHAR(work_date, 'YYYY-MM-DD') AS work_date, session_code,
           TO_CHAR(recorded_at_riyadh, 'YYYY-MM-DD HH24:MI') AS recorded_at
      FROM v_assignments_current
     WHERE type_code = 'IN_CHARGE'
       AND work_date BETWEEN TO_DATE(:d, 'YYYY-MM-DD') AND TO_DATE(:d, 'YYYY-MM-DD') + 4
       AND (:sid IS NULL OR staff_id = :sid)`, { d: today, sid: staffId });
  return actingFrom(rows, now);
}

module.exports = { actingStaff, actingFrom, prevWorkday };
