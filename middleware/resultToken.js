const db = require('../config/db');

module.exports = async (req, res, next) => {
  if (['Admin', 'Teacher', 'Bursar'].includes(req.user?.role)) return next();

  const code = String(req.query.token || '').trim().toUpperCase();
  if (!code) return res.status(403).json({ success: false, message: 'Access token required.' });

  try {
    const [[tok]] = await db.pool.query(
      `SELECT 1 FROM access_tokens
       WHERE code = ? AND student_id = ? AND revoked = 0 AND expires_at > NOW()`,
      [code, req.params.studentId.toUpperCase()]
    );
    if (!tok) return res.status(403).json({ success: false, message: 'Invalid or expired token.' });
    next();
  } catch (e) {
    console.error('[resultToken]', e.message);
    res.status(500).json({ success: false, message: 'Could not check the token.' });
  }
};
