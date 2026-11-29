'use strict';

/**
 * services/archiveData.js — moves a student's own data into the archived_* tables.
 *
 * Works on shared hosting: it needs no stored procedures and never reads
 * information_schema (many hosts block it). Column lists come from SHOW COLUMNS.
 *
 *   moveStudentData(id, removeLive)  copy everything into archived_*; when
 *                                    removeLive is true, also take the academic rows
 *                                    (results, remarks, attendance, domain
 *                                    assessments, subject choices) out of the live
 *                                    tables. Fee and levy records are only copied.
 *   restoreStudentData(id)           bring the academic rows back and clear the copies
 *   repairArchive(removeLive)        for every student already in student_archive:
 *                                    switch them off and move their data
 *
 * Every move is one transaction: either all of it happens or none of it.
 */

const db = require('../config/db');

const TABLES = [
  { live: 'students',                    arch: 'archived_students',                    key: 'id',         academic: false },
  { live: 'results',                     arch: 'archived_results',                     key: 'student_id', academic: true  },
  { live: 'report_card_remarks',         arch: 'archived_report_card_remarks',         key: 'student_id', academic: true  },
  { live: 'attendance',                  arch: 'archived_attendance',                  key: 'student_id', academic: true  },
  { live: 'domain_assessments',          arch: 'archived_domain_assessments',          key: 'student_id', academic: true  },
  { live: 'student_subject_allocations', arch: 'archived_student_subject_allocations', key: 'student_id', academic: true  },
  { live: 'fee_payments',                arch: 'archived_fee_payments',                key: 'student_id', academic: false },
  { live: 'fee_ledger',                  arch: 'archived_fee_ledger',                  key: 'student_id', academic: false },
  { live: 'levy_payments',               arch: 'archived_levy_payments',               key: 'student_id', academic: false },
];

const q = (name) => '`' + String(name).replace(/`/g, '') + '`';
const isGenerated = (col) => /GENERATED/i.test(col.Extra || '');

/** Creates the archived_* tables if missing and adds any column the live tables gained later. */
async function ensureArchiveTables() {
  for (const t of TABLES) {
    await db.run(`CREATE TABLE IF NOT EXISTS ${q(t.arch)} LIKE ${q(t.live)}`);
  }

  for (const t of TABLES) {
    const live = await db.query(`SHOW COLUMNS FROM ${q(t.live)}`);
    const arch = await db.query(`SHOW COLUMNS FROM ${q(t.arch)}`);
    const have = new Set(arch.map((c) => c.Field));

    for (const col of live) {
      if (have.has(col.Field) || isGenerated(col)) continue;
      await db.run(`ALTER TABLE ${q(t.arch)} ADD COLUMN ${q(col.Field)} ${col.Type} NULL`);
    }
  }
}

/** Copies one student's rows between two tables, using the columns they share. */
async function copyRows(conn, from, to, key, studentId, replace) {
  const [fromCols] = await conn.query(`SHOW COLUMNS FROM ${q(from)}`);
  const [toCols]   = await conn.query(`SHOW COLUMNS FROM ${q(to)}`);

  const writable = new Set(toCols.filter((c) => !isGenerated(c)).map((c) => c.Field));
  const cols = fromCols
    .filter((c) => !isGenerated(c) && writable.has(c.Field))
    .map((c) => q(c.Field))
    .join(', ');

  if (!cols) return 0;

  const [result] = await conn.query(
    `${replace ? 'REPLACE' : 'INSERT IGNORE'} INTO ${q(to)} (${cols})
     SELECT ${cols} FROM ${q(from)} WHERE ${q(key)} = ?`,
    [studentId]
  );
  return result.affectedRows || 0;
}

async function withTransaction(work) {
  const conn = await db.pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await work(conn);
    await conn.commit();
    return out;
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

/** Copy a student's data into the archive (and optionally out of the live tables). */
async function moveStudentData(studentId, removeLive = true, opts = {}) {
  if (!opts.skipSync) await ensureArchiveTables();   // also picks up columns added since last time

  return withTransaction(async (conn) => {
    const copied = {};
    for (const t of TABLES) {
      copied[t.live] = await copyRows(conn, t.live, t.arch, t.key, studentId, true);
    }

    if (removeLive) {
      for (const t of TABLES.filter((x) => x.academic)) {
        await conn.query(`DELETE FROM ${q(t.live)} WHERE ${q(t.key)} = ?`, [studentId]);
      }
    }
    return copied;
  });
}

/** Put a student's academic data back and clear the archived copies. */
async function restoreStudentData(studentId) {
  await ensureArchiveTables();

  return withTransaction(async (conn) => {
    for (const t of TABLES.filter((x) => x.academic)) {
      await copyRows(conn, t.arch, t.live, t.key, studentId, false);
    }
    for (const t of TABLES) {
      await conn.query(`DELETE FROM ${q(t.arch)} WHERE ${q(t.key)} = ?`, [studentId]);
    }
    return true;
  });
}

/** Fix students that are in student_archive but are still active / have data in live tables. */
async function repairArchive(removeLive = true) {
  await ensureArchiveTables();
  const rows = await db.query('SELECT id FROM student_archive');
  const failed = [];
  let fixed = 0;

  for (const row of rows) {
    try {
      await db.run(`UPDATE students SET active=0, status='left' WHERE id=?`, [row.id]);
      const cached = db.findStudent && db.findStudent(row.id);
      if (cached) { cached.active = false; cached.status = 'left'; }
      await moveStudentData(row.id, removeLive, { skipSync: true });
      fixed += 1;
    } catch (error) {
      failed.push({ id: row.id, error: error.message });
    }
  }
  return { processed: rows.length, fixed, failed };
}

module.exports = { ensureArchiveTables, moveStudentData, restoreStudentData, repairArchive };
