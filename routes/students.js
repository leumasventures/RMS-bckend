'use strict';
/**
 * routes/students.js — Sacred Heart College
 *
 *  • POST /parent-login        — verifies phone, issues parent JWT (8 h), rate limited
 *  • GET  /:id                 — parent (own ward) or staff
 *  • GET  /:id/attendance      — parent (own ward) or staff
 *  • GET  /:id/results         — parents also need a result access token
 *  • GET  /:id/report-card     — parents also need a result access token
 *  • All write operations require a staff JWT
 */

const express  = require('express');
const jwt      = require('jsonwebtoken');
const db       = require('../config/db');
const ctrl     = require('../controllers/studentController');
const { authenticate, authorize }       = require('../middleware/auth');
const { parentAuth, requireOwnStudent } = require('../middleware/parentAuth');
const resultToken = require('../middleware/resultToken');

const router    = express.Router();
const adminOnly = authorize('Admin');
const staffOnly = authorize('Admin', 'Teacher');

const SECRET = process.env.JWT_PARENT_SECRET || process.env.JWT_ACCESS_SECRET;

router.options('*', (_req, res) => res.sendStatus(204));

/* ── Limit login guessing: 10 attempts per IP every 15 minutes ── */
const tries = new Map();
function loginLimit(req, res, next) {
  const now = Date.now();
  let t = tries.get(req.ip);
  if (!t || now > t.reset) tries.set(req.ip, t = { n: 0, reset: now + 15 * 60000 });
  if (++t.n > 10) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' });
  }
  next();
}

/* ═══════════════════════════════════════════════════════════════════════
   PUBLIC — parent login
═══════════════════════════════════════════════════════════════════════ */
router.post('/parent-login', loginLimit, async (req, res) => {
  try {
    const { studentId, phone } = req.body || {};
    if (!studentId || !phone) {
      return res.status(400).json({ success: false, message: 'studentId and phone are required.' });
    }

    const [[student]] = await db.pool.query(
      `SELECT s.id, s.name, c.name AS class_name, s.arm, s.phone
       FROM   students s
       LEFT JOIN classes c ON c.id = s.class_id
       WHERE  s.id = ? AND s.active = 1
       LIMIT  1`,
      [String(studentId).trim().toUpperCase()]
    );

    // Strip spaces and dashes, turn +234 / 234 into 0
    const norm    = p => String(p || '').replace(/[\s-]/g, '').replace(/^(\+234|234)/, '0');
    const stored  = norm(student?.phone);
    const entered = norm(phone);

    // Same message for a wrong ID or phone, so student IDs cannot be probed
    if (stored.length < 8 || entered.slice(-8) !== stored.slice(-8)) {
      return res.status(401).json({
        success: false,
        message: 'Student ID or phone number does not match our records. Please contact the school office.',
      });
    }

    const token = jwt.sign(
      { type: 'parent', studentId: student.id, name: student.name },
      SECRET,
      { expiresIn: '8h' }
    );

    return res.json({
      success: true,
      message: 'Login successful.',
      token,
      student: {
        id:         student.id,
        name:       student.name,
        class_name: student.class_name || '',
        class:      student.class_name || '',
        arm:        student.arm        || '',
      },
    });
  } catch (e) {
    console.error('[parent-login]', e.message);
    return res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
  }
});

/* ═══════════════════════════════════════════════════════════════════════
   STAFF routes
═══════════════════════════════════════════════════════════════════════ */
router.get('/export', authenticate, adminOnly, ctrl.exportStudents);
router.post('/bulk',  authenticate, adminOnly, ctrl.bulkCreate);
router.get('/',       authenticate, ctrl.getAll);
router.post('/',      authenticate, adminOnly, ctrl.create);

/* ═══════════════════════════════════════════════════════════════════════
   PARENT + STAFF routes
═══════════════════════════════════════════════════════════════════════ */
const ownStudent = [parentAuth, requireOwnStudent];

router.get('/:id',             ...ownStudent, ctrl.getOne);
router.get('/:id/attendance',  ...ownStudent, ctrl.getAttendance);
router.get('/:id/results',     ...ownStudent, resultToken, ctrl.getResults);
router.get('/:id/report-card', ...ownStudent, resultToken, ctrl.getReportCard);

router.get('/:id/summary',     authenticate, staffOnly, ctrl.getSummary);

/* ── Staff-only changes ── */
router.put('/:id',              authenticate, adminOnly, ctrl.update);
router.patch('/:id/transfer',   authenticate, adminOnly, ctrl.transfer);
router.patch('/:id/attendance', authenticate, staffOnly, ctrl.updateAttendance);
router.patch('/:id/status',     authenticate, adminOnly, ctrl.setStatus);
router.delete('/:id',           authenticate, adminOnly, ctrl.remove);

module.exports = router;
