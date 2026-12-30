'use strict';
/**
 * middleware/parentAuth.js — Sacred Heart College
 * ─────────────────────────────────────────────────
 * Accepts EITHER:
 *   a) Parent JWT  — issued by POST /api/students/parent-login
 *                    payload: { type:'parent', studentId, name }
 *   b) Staff JWT   — the normal authenticate JWT
 *                    payload: { id, role, ... }
 *
 * Sets on req:
 *   req.isParent        true | false
 *   req.parentStudentId the ward's student ID  (parent only)
 *   req.user            full user object        (staff only)
 */

const jwt = require('jsonwebtoken');

const SECRET = process.env.JWT_PARENT_SECRET || process.env.JWT_ACCESS_SECRET;
if (!SECRET) throw new Error('JWT_ACCESS_SECRET env var is not set.');

const ALLOWED = [
  'https://sacredheartcollegeaba.com',
  'https://www.sacredheartcollegeaba.com',
  'http://localhost:3000','http://localhost:5000',
  'http://localhost:5002','http://127.0.0.1:5500',
];

function setCors(req, res) {
  const o = req.headers.origin;
  if (o && ALLOWED.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
}

/**
 * parentAuth(req, res, next)
 * Authenticates parent OR staff token.
 */
const { authenticate } = require('./auth');

exports.parentAuth = (req, res, next) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : req.cookies?.access_token;
  let payload = null;
  try { payload = jwt.verify(token, SECRET); } catch {}

  if (payload?.type === 'parent') {
    req.isParent = true;
    req.parentStudentId = payload.studentId;
    req.user = { role: 'Parent', wardId: payload.studentId, ward_id: payload.studentId };
    return next();
  }
  return authenticate(req, res, () => {
    req.isParent = req.user.role === 'Parent';
    req.parentStudentId = req.user.wardId || req.user.ward_id;
    next();
  });
};

/**
 * requireOwnStudent(req, res, next)
 * Must be used AFTER parentAuth.
 * Parents can only access their own ward's data.
 * Staff bypass this check entirely.
 *
 * Reads student ID from (first match):
 *   req.params.studentId | req.params.id | req.query.sid
 */
exports.requireOwnStudent = (req, res, next) => {
  if (!req.isParent) return next(); // staff — unrestricted

  const requested = (
    req.params.studentId ||
    req.params.id        ||
    req.query.sid        ||
    ''
  ).trim();

  if (!requested) {
    return res.status(400).json({ success: false, message: 'Student ID is required.' });
  }
  if (requested !== req.parentStudentId) {
    setCors(req, res);
    return res.status(403).json({
      success: false,
      message: "Access denied — you may only view your ward's records.",
    });
  }
  next();
};
