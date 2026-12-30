'use strict';
// routes/tokenSend.js — POST /api/access-tokens/send  { codes: [], channels: ['email','sms'] }
const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const db = require('../config/db');
const emailService = require('../services/emailService');
const { sendSms } = require('../services/smsService');

const router = express.Router();
const PORTAL = process.env.PARENT_PORTAL_URL || 'https://sacredheartcollegeaba.com/parentportal.html';
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

router.post('/send', authenticate, authorize('Admin'), async (req, res) => {
  const { codes = [], channels = [] } = req.body || {};
  if (!Array.isArray(codes) || !codes.length || codes.length > 50 || !Array.isArray(channels) || !channels.length)
    return res.status(400).json({ success: false, message: 'Send 1 to 50 codes and choose email or SMS.' });

  const results = [];
  for (const code of codes) {
    const out = { code, email: null, sms: null };
    results.push(out);
    try {
      const [[t]] = await db.pool.query('SELECT * FROM access_tokens WHERE code = ?', [code]);
      if (!t || t.revoked || new Date(t.expires_at) < new Date()) { out.error = 'Token not active'; continue; }
      const [[s]] = await db.pool.query('SELECT * FROM students WHERE id = ?', [t.student_id]);
      if (!s) { out.error = 'Student not found'; continue; }
      const until = new Date(t.expires_at).toLocaleDateString('en-GB');

      if (channels.includes('email')) {
        try {
          if (!s.parent_email) throw new Error('No parent email');
          if (!emailService.isEnabled()) throw new Error('Email is not enabled');
          const sent = await emailService.sendEmail({
            to: s.parent_email,
            subject: `Report card access token for ${s.name}`,
            html: `<p>Dear ${esc(s.parent || 'Parent/Guardian')},</p>
              <p>Your access token for ${esc(s.name)}'s ${esc(t.term)} ${esc(t.session)} report card is <b>${esc(t.code)}</b>. It expires on ${until}.</p>
              <p>Sign in at <a href="${PORTAL}">${PORTAL}</a> with student ID <b>${esc(s.id)}</b> and your registered phone number.</p>
              <p>Do not share this token.</p>`,
          });
          if (sent?.success === false) throw new Error(sent.error || 'Email failed');
          out.email = 'sent';
        } catch (e) { out.email = e.message; }
      }

      if (channels.includes('sms')) {
        try {
          await sendSms(s.phone, `SAHARCO result token: ${t.code} (valid to ${until}). Student ID ${s.id}. ${PORTAL}`);
          out.sms = 'sent';
        } catch (e) { out.sms = e.message; }
      }
    } catch (e) {
      console.error('[token send]', e.message);
      out.error = 'Could not send';
    }
  }
  res.json({ success: true, data: results });
});

module.exports = router;
