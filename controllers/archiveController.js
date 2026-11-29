
'use strict';

/**
 * archiveController.js — Former students and staff archive
 *
 * Student records are retained in student_archive. The students row remains
 * in the live table but is marked inactive. Academic data is moved by the
 * archive_student_data() stored procedure when that procedure is installed.
 *
 * Set ARCHIVE_KEEP_LIVE_DATA=true to copy academic data to archived_* tables
 * without deleting the corresponding live rows.
 */

const db = require('../config/db');
const archiveData = require('../services/archiveData');

const fail = (res, status, message) =>
  res.status(status).json({ success: false, message });

const ok = (res, data, meta = {}, status = 200) =>
  res.status(status).json({ success: true, ...meta, data });

/* -------------------------------------------------------------------------- */
/* SCHEMA COMPATIBILITY                                                       */
/* -------------------------------------------------------------------------- */

let archiveSchemaPromise = null;

async function ensureArchiveSchema() {
  if (!archiveSchemaPromise) {
    archiveSchemaPromise = db.run(
      "ALTER TABLE student_archive MODIFY exit_reason VARCHAR(30) NOT NULL DEFAULT 'Graduated'"
    ).catch((error) => {
      archiveSchemaPromise = null;
      console.warn('[archive] exit_reason schema update skipped:', error.message);
      throw error;
    });
  }

  return archiveSchemaPromise;
}

/* -------------------------------------------------------------------------- */
/* RESPONSE SHAPING                                                           */
/* -------------------------------------------------------------------------- */

function shapeArchivedStudent(row) {
  if (!row) return row;

  return {
    ...row,
    archive_type: row.exit_reason,
    notes: row.exit_note,
    session: row.exit_session,
    effective_date: row.archived_at
      ? new Date(row.archived_at).toISOString().slice(0, 10)
      : null,
    class: row.last_class,
    arm: row.last_arm,
  };
}

function shapeArchivedStaff(row) {
  if (!row) return row;

  return {
    ...row,
    archive_type: row.exit_reason,
    notes: row.exit_note,
    effective_date: row.date_left || (
      row.archived_at
        ? new Date(row.archived_at).toISOString().slice(0, 10)
        : null
    ),
    class: row.last_class,
    arm: row.last_arm,
  };
}

function csvCell(value) {
  if (value === null || value === undefined) return '""';
  return `"${String(value).replace(/"/g, '""')}"`;
}

/* -------------------------------------------------------------------------- */
/* STUDENT ARCHIVE                                                            */
/* -------------------------------------------------------------------------- */

/** GET /api/archive/students */
exports.getAllStudents = async (req, res) => {
  try {
    const { exit_reason, exit_year, search } = req.query;

    let sql = 'SELECT * FROM student_archive WHERE 1=1';
    const params = [];

    if (exit_reason) {
      sql += ' AND exit_reason=?';
      params.push(exit_reason);
    }

    if (exit_year) {
      sql += ' AND exit_year=?';
      params.push(exit_year);
    }

    if (search) {
      sql += ' AND (name LIKE ? OR id LIKE ? OR parent LIKE ?)';
      const query = `%${search}%`;
      params.push(query, query, query);
    }

    sql += ' ORDER BY archived_at DESC';

    const rows = (await db.query(sql, params)).map(shapeArchivedStudent);
    return ok(res, rows, { count: rows.length });

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** GET /api/archive/students/:id */
exports.getOneStudent = async (req, res) => {
  try {
    const studentId = req.params.id;

    const row = await db.query1(
      'SELECT * FROM student_archive WHERE id=?',
      [studentId]
    );

    if (!row) {
      return fail(res, 404, 'Archived student not found.');
    }

    // Prefer archived results, falling back to live results.
    let results = [];

    try {
      results = await db.query(
        `SELECT * FROM archived_results
         WHERE student_id=?
         ORDER BY session, term`,
        [studentId]
      );
    } catch (error) {
      console.warn(
        '[archive] archived_results lookup unavailable; using live results:',
        error.message
      );
    }

    if (!results || results.length === 0) {
      results = await db.query(
        `SELECT * FROM results
         WHERE student_id=?
         ORDER BY session, term`,
        [studentId]
      );
    }

    return ok(res, {
      ...shapeArchivedStudent(row),
      results: results || [],
    });

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/* -------------------------------------------------------------------------- */
/* KEEP THE SERVER'S IN-MEMORY STUDENT LIST IN STEP WITH THE DATABASE         */
/* -------------------------------------------------------------------------- */

/*
 * db.students is a cache used by report cards, class lists, access tokens, etc.
 * Update the cached object so an archived student disappears immediately.
 */
function syncStudentCache(studentId, patch) {
  if (typeof db.findStudent !== 'function') return;

  const cached = db.findStudent(studentId);

  if (cached) {
    Object.assign(cached, patch);
  }
}

/*
 * Completes the live-row and academic-data steps when an archive snapshot
 * already exists. The stored procedure should be safe to retry.
 */
async function finishArchive(studentId) {
  await db.run(
    `UPDATE students SET active=0, status='left' WHERE id=?`,
    [studentId]
  );

  syncStudentCache(studentId, {
    active: false,
    status: 'left',
  });

  let dataMoved = false;
  let dataMoveError = null;

  try {
    const removeLive =
      process.env.ARCHIVE_KEEP_LIVE_DATA === 'true' ? 0 : 1;

    await archiveData.moveStudentData(studentId, removeLive === 1);

    dataMoved = true;

  } catch (error) {
    dataMoveError = error.message;

    console.error(
      '[archive] Academic data transfer failed for',
      studentId,
      '-',
      error.message
    );
  }

  return { dataMoved, dataMoveError };
}

/** POST /api/archive/students/:studentId */
exports.archiveStudent = async (req, res) => {
  try {
    const { studentId } = req.params;

    await ensureArchiveSchema();

    const body = req.body ?? {};

    // Accept both database and dashboard field names.
    const exit_reason = body.exit_reason || body.archive_type || 'Graduated';
    const exit_note = body.exit_note || body.notes || body.reason || null;
    const exit_term = body.exit_term || null;
    const exit_session = body.exit_session || body.session || null;
    const forwarding_addr = body.forwarding_addr || null;
    const certificate_no = body.certificate_no || null;
    const final_gpa = body.final_gpa ?? null;
    const lastClassOver = body.last_class || null;
    const lastArmOver = body.last_arm || null;

    const student = await db.query1(
      `SELECT s.*, c.name AS class_name
       FROM students s
       LEFT JOIN classes c ON c.id=s.class_id
       WHERE s.id=?`,
      [studentId]
    );

    if (!student) {
      return fail(res, 404, 'Student not found.');
    }

    const exists = await db.query1(
      'SELECT id, exit_reason FROM student_archive WHERE id=?',
      [studentId]
    );

    if (exists) {
      /*
       * An earlier attempt may have created the archive snapshot but failed
       * before deactivating the student or transferring academic records.
       *
       * Complete the remaining operations instead of returning HTTP 409.
       */
      const finished = await finishArchive(studentId);

      return ok(
        res,
        {
          id: studentId,
          archived: true,
          alreadyArchived: true,
          exit_reason: exists.exit_reason || exit_reason,
          ...finished,
        },
        {
          message: finished.dataMoved
            ? `${student.name} was already in the archive; the remaining archive steps have been completed.`
            : `${student.name} is in the archive and has been removed from active lists, but academic data transfer did not complete.`,
        }
      );
    }

    const admissionYear = student.created_at
      ? new Date(student.created_at).getFullYear().toString()
      : null;

    const exitYear = exit_session
      ? String(exit_session).split('/').pop()
      : new Date().getFullYear().toString();

    // Save archive snapshot.
    await db.run(
      `INSERT INTO student_archive
       (id, name, last_class, last_arm, gender, dob, parent, phone, address,
        admission_year, exit_year, exit_term, exit_session, exit_reason, exit_note,
        final_gpa, certificate_no, forwarding_addr, archived_by, original_data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        student.id,
        student.name,
        lastClassOver || student.class_name,
        lastArmOver || student.arm,
        student.gender,
        student.dob,
        student.parent,
        student.phone,
        student.address,
        admissionYear,
        exitYear,
        exit_term,
        exit_session,
        exit_reason,
        exit_note,
        final_gpa,
        certificate_no,
        forwarding_addr,
        req.user?.name || null,
        JSON.stringify(student),
      ]
    );

    // Keep the student row but mark it inactive.
    await db.run(
      `UPDATE students SET active=0, status='left' WHERE id=?`,
      [studentId]
    );

    syncStudentCache(studentId, {
      active: false,
      status: 'left',
    });

    // Move academic data into archived_* tables.
    // removeLive = 1: remove original academic records after copying.
    // removeLive = 0: retain original academic records.
    let dataMoved = false;
    let dataMoveError = null;

    try {
      const removeLive =
        process.env.ARCHIVE_KEEP_LIVE_DATA === 'true' ? 0 : 1;

      await archiveData.moveStudentData(studentId, removeLive === 1);

      dataMoved = true;

    } catch (error) {
      dataMoveError = error.message;

      console.error(
        '[archive] Academic data transfer failed for',
        studentId,
        '-',
        error.message
      );
    }

    return ok(
      res,
      {
        id: studentId,
        archived: true,
        exit_reason,
        dataMoved,
        dataMoveError,
      },
      {
        message: dataMoved
          ? `${student.name} has been archived as "${exit_reason}".`
          : `${student.name} has been archived, but academic data transfer did not complete. The student's academic records have not been confirmed as moved.`,
      },
      201
    );

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** DELETE /api/archive/students/:id/restore */
exports.restoreStudent = async (req, res) => {
  try {
    const studentId = req.params.id;

    const archived = await db.query1(
      'SELECT * FROM student_archive WHERE id=?',
      [studentId]
    );

    if (!archived) {
      return fail(res, 404, 'Archived student not found.');
    }

    const { class: newClass, arm: newArm } = req.body ?? {};

    let classObject = null;

    if (newClass) {
      classObject = db.findClass(newClass);

      if (!classObject) {
        return fail(res, 400, `Class "${newClass}" does not exist.`);
      }
    }

    /*
     * Restore academic records before deleting the archive record.
     * If restoration fails, retain the archive record.
     */
    try {
      await archiveData.restoreStudentData(studentId);

    } catch (error) {
      console.error(
        '[archive] Academic data restoration failed for',
        studentId,
        '-',
        error.message
      );

      return fail(
        res,
        500,
        `Student restoration stopped because archived academic data could not be restored. The archive record has been retained. Details: ${error.message}`
      );
    }

    // Apply optional class and arm changes.
    if (classObject) {
      await db.run(
        `UPDATE students
         SET class_id=?, arm=COALESCE(?, arm)
         WHERE id=?`,
        [classObject.id, newArm || null, studentId]
      );

    } else if (newArm) {
      await db.run(
        'UPDATE students SET arm=? WHERE id=?',
        [newArm, studentId]
      );
    }

    // Reactivate student.
    await db.run(
      `UPDATE students SET active=1, status='active' WHERE id=?`,
      [studentId]
    );

    // Delete the archive snapshot only after successful restoration.
    await db.run(
      'DELETE FROM student_archive WHERE id=?',
      [studentId]
    );

    // Update the in-memory cache only after all database steps succeed.
    syncStudentCache(studentId, {
      active: true,
      status: 'active',
      ...(classObject ? {
        class_id: classObject.id,
        class: newClass,
      } : {}),
      ...(newArm ? { arm: newArm } : {}),
    });

    return ok(res, {
      id: studentId,
      restored: true,
      class: newClass || null,
      arm: newArm || null,
      message: `${archived.name} has been restored to active students.`,
    });

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** POST /api/archive/repair
 *  Fixes students that are already in the archive but still show as active,
 *  and moves their data into the archived_* tables. Safe to run more than once. */
exports.repairArchive = async (req, res) => {
  try {
    const removeLive = process.env.ARCHIVE_KEEP_LIVE_DATA !== 'true';
    const result = await archiveData.repairArchive(removeLive);
    return ok(res, result, {
      message: `${result.fixed} of ${result.processed} archived student(s) repaired.`
        + (result.failed.length ? ` ${result.failed.length} failed.` : ''),
    });
  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** GET /api/archive/students/export/csv */
exports.exportStudentsCSV = async (req, res) => {
  try {
    const rows = await db.query(
      'SELECT * FROM student_archive ORDER BY exit_year DESC, name'
    );

    const headers = [
      'ID',
      'Name',
      'Last Class',
      'Arm',
      'Gender',
      'Exit Year',
      'Exit Session',
      'Exit Reason',
      'Certificate No',
      'Admission Year',
      'Parent',
    ];

    const lines = [
      headers.map(csvCell).join(','),
      ...rows.map((row) => [
        row.id,
        row.name,
        row.last_class,
        row.last_arm,
        row.gender,
        row.exit_year,
        row.exit_session,
        row.exit_reason,
        row.certificate_no,
        row.admission_year,
        row.parent,
      ].map(csvCell).join(',')),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="student_archive.csv"'
    );

    return res.send('\uFEFF' + lines.join('\r\n'));

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/* -------------------------------------------------------------------------- */
/* STAFF ARCHIVE                                                              */
/* -------------------------------------------------------------------------- */

/** GET /api/archive/staff */
exports.getAllStaff = async (req, res) => {
  try {
    const { exit_reason, exit_year, category, search } = req.query;

    let sql = 'SELECT * FROM staff_archive WHERE 1=1';
    const params = [];

    if (exit_reason) {
      sql += ' AND exit_reason=?';
      params.push(exit_reason);
    }

    if (exit_year) {
      sql += ' AND exit_year=?';
      params.push(exit_year);
    }

    if (category) {
      sql += ' AND category=?';
      params.push(category);
    }

    if (search) {
      sql += ' AND (name LIKE ? OR id LIKE ? OR department LIKE ?)';
      const query = `%${search}%`;
      params.push(query, query, query);
    }

    sql += ' ORDER BY archived_at DESC';

    const rows = (await db.query(sql, params)).map(shapeArchivedStaff);

    return ok(res, rows, { count: rows.length });

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** GET /api/archive/staff/:id */
exports.getOneStaff = async (req, res) => {
  try {
    const row = await db.query1(
      'SELECT * FROM staff_archive WHERE id=?',
      [req.params.id]
    );

    if (!row) {
      return fail(res, 404, 'Archived staff not found.');
    }

    return ok(res, shapeArchivedStaff(row));

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** POST /api/archive/staff/:staffId */
exports.archiveStaff = async (req, res) => {
  try {
    const { staffId } = req.params;

    const {
      exit_reason = 'Resigned',
      exit_note,
      date_left,
      reference_given = 0,
    } = req.body ?? {};

    const staff = await db.query1(
      `SELECT st.*, c.name AS class_name
       FROM staff st
       LEFT JOIN classes c ON c.id=st.class_id
       WHERE st.id=?`,
      [staffId]
    );

    if (!staff) {
      return fail(res, 404, 'Staff member not found.');
    }

    const exists = await db.query1(
      'SELECT id FROM staff_archive WHERE id=?',
      [staffId]
    );

    if (exists) {
      return fail(res, 409, `Staff ${staffId} is already in the archive.`);
    }

    const leftDate = date_left || new Date().toISOString().slice(0, 10);
    const exitYear = leftDate.slice(0, 4);

    let serviceYears = null;

    if (staff.date_joined) {
      const milliseconds =
        new Date(leftDate) - new Date(staff.date_joined);

      serviceYears = Number(
        (milliseconds / (1000 * 60 * 60 * 24 * 365.25)).toFixed(1)
      );
    }

    await db.run(
      `INSERT INTO staff_archive
       (id, name, gender, phone, email, date_joined, date_left, exit_year,
        category, position, department, subject, qualification, experience,
        exit_reason, exit_note, service_years, reference_given,
        last_class, last_arm, archived_by, original_data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        staff.id,
        staff.name,
        staff.gender,
        staff.phone,
        staff.email,
        staff.date_joined,
        leftDate,
        exitYear,
        staff.category,
        staff.position,
        staff.department,
        staff.subject,
        staff.qualification,
        staff.experience,
        exit_reason,
        exit_note || null,
        serviceYears,
        reference_given ? 1 : 0,
        staff.class_name,
        staff.arm,
        req.user?.name || null,
        JSON.stringify(staff),
      ]
    );

    await db.run(
      `UPDATE staff SET status='Resigned' WHERE id=?`,
      [staffId]
    );

    return ok(
      res,
      {
        id: staffId,
        archived: true,
        exit_reason,
        serviceYears,
      },
      {
        message: `${staff.name} has been archived as "${exit_reason}".`,
      },
      201
    );

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** DELETE /api/archive/staff/:id/restore */
exports.restoreStaff = async (req, res) => {
  try {
    const staffId = req.params.id;

    const archived = await db.query1(
      'SELECT * FROM staff_archive WHERE id=?',
      [staffId]
    );

    if (!archived) {
      return fail(res, 404, 'Archived staff not found.');
    }

    await db.run(
      `UPDATE staff SET status='Active' WHERE id=?`,
      [staffId]
    );

    await db.run(
      'DELETE FROM staff_archive WHERE id=?',
      [staffId]
    );

    return ok(res, {
      id: staffId,
      restored: true,
      message: `${archived.name} has been restored to active staff.`,
    });

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/** GET /api/archive/staff/export/csv */
exports.exportStaffCSV = async (req, res) => {
  try {
    const rows = await db.query(
      'SELECT * FROM staff_archive ORDER BY exit_year DESC, name'
    );

    const headers = [
      'ID',
      'Name',
      'Gender',
      'Category',
      'Position',
      'Department',
      'Date Joined',
      'Date Left',
      'Exit Year',
      'Service Years',
      'Exit Reason',
      'Reference Given',
    ];

    const lines = [
      headers.map(csvCell).join(','),
      ...rows.map((row) => [
        row.id,
        row.name,
        row.gender,
        row.category,
        row.position,
        row.department,
        row.date_joined,
        row.date_left,
        row.exit_year,
        row.service_years,
        row.exit_reason,
        row.reference_given ? 'Yes' : 'No',
      ].map(csvCell).join(',')),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="staff_archive.csv"'
    );

    return res.send('\uFEFF' + lines.join('\r\n'));

  } catch (error) {
    return fail(res, 500, error.message);
  }
};

/* -------------------------------------------------------------------------- */
/* ARCHIVE STATISTICS                                                         */
/* -------------------------------------------------------------------------- */

/** GET /api/archive/stats */
exports.getStats = async (req, res) => {
  try {
    const [studentRow, staffRow] = await Promise.all([
      db.query1('SELECT COUNT(*) AS cnt FROM student_archive'),
      db.query1('SELECT COUNT(*) AS cnt FROM staff_archive'),
    ]);

    const byReason = await db.query(
      `SELECT exit_reason, COUNT(*) AS cnt
       FROM student_archive
       GROUP BY exit_reason`
    );

    return ok(res, {
      archivedStudents: Number(studentRow?.cnt || 0),
      archivedStaff: Number(staffRow?.cnt || 0),
      byReason,
    });

  } catch (error) {
    return fail(res, 500, error.message);
  }
};
