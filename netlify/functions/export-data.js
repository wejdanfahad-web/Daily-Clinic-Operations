// GET /api/export-data?table=NAME&offset=N  — CIC only, read-only.
// Hands back one page (up to 1000 rows) of one table so public/export.html can build a full
// backup file for the move to Power Apps. Nothing is changed in the database.
const { query } = require('./lib/db');
const { handler, json, HttpError, requireRealCic } = require('./lib/http');

// table -> ORDER BY (primary key) so paging never skips or repeats a row
const TABLES = {
  clinics: 'clinic_id',
  staff: 'staff_id',
  doctor_categories: 'category_code',
  doctors: 'doctor_id',
  doctor_aliases: 'alias_norm',
  rotations: 'rotation_code',
  assignment_types: 'type_code',
  assignment_logs: 'log_id',
  rotation_baseline: 'staff_id, rotation_code',
  staff_rotation_eligibility: 'staff_id, rotation_code',
  equipment_catalog: 'item_id',
  equipment_ppm: 'equipment_id',
  equipment_history: 'hist_id',
  notification_log: 'notification_id',
  monthly_reports: 'report_id',
  clinic_checklists: 'checklist_id',
  session_times: 'session_code',
  semesters: 'semester_id',
  doctor_timetable: 'timetable_id',
  staff_leave: 'leave_id',
  schedule_drafts: 'work_date',
  surgery_bookings: 'booking_id',
  appraisal_steps: 'appraisal_year, step_no',
  staff_appraisals: 'appraisal_id',
  n2o_bookings: 'booking_id',
  announcements: 'announcement_id',
  fixed_assistants: 'fixed_id',
  // derived: today's rotation counts, so the new system starts with the exact same queues
  v_rotation_queue: 'rotation_code, staff_id',
};

// columns never copied (logins move to Microsoft accounts)
const SKIP = new Set(['password_hash', 'failed_logins', 'locked_until', 'must_change_pw']);
const PAGE = 1000;

exports.handler = handler(['GET'], async (event) => {
  requireRealCic(event);
  const q = event.queryStringParameters || {};
  if (!q.table) return json(200, { tables: Object.keys(TABLES) });
  const order = TABLES[q.table];
  if (!order) throw new HttpError(400, 'Unknown table.');
  const offset = Math.max(0, Number(q.offset) || 0);

  // CLOB columns come back as text; DATE columns as ISO strings
  const rows = await query(
    `SELECT * FROM ${q.table} ORDER BY ${order} OFFSET :o ROWS FETCH NEXT ${PAGE} ROWS ONLY`,
    { o: offset }, { limit: PAGE });
  const clean = rows.map((r) => {
    const o = {};
    for (const [k, v] of Object.entries(r)) if (!SKIP.has(k)) o[k] = v;
    return o;
  });
  return json(200, { table: q.table, offset, rows: clean, more: clean.length === PAGE });
});
