'use strict';
/**
 * routes/studentFinance.js — Sacred Heart College
 *  • Read endpoints accept a parent JWT or a staff JWT (parents: own ward only).
 *  • Write endpoints and exports require a staff JWT.
 */
const express = require('express');
const fc      = require('../controllers/studentFinanceController');
const { authenticate, authorize }       = require('../middleware/auth');
const { parentAuth, requireOwnStudent } = require('../middleware/parentAuth');

const router      = express.Router();
const adminBursar = [authenticate, authorize('Admin', 'Bursar')];
const adminOnly   = [authenticate, authorize('Admin')];

/* Copy ?sid= (or body studentId) into req.params for the controller */
function sid(req, res, next) {
  const id = String(req.query.sid || req.query.studentId || req.body?.studentId || '').trim();
  if (!id) return res.status(400).json({ success: false, message: 'sid (student ID) is required.' });
  req.params.studentId = id;
  next();
}

const read = [parentAuth, sid, requireOwnStudent];

/* ── Read: parent or staff ── */
router.get('/summary',            ...read, fc.getSummary);
router.get('/charges',            ...read, fc.getCharges);
router.get('/payments',           ...read, fc.getPayments);
router.get('/levies',             ...read, fc.getLevies);
router.get('/ledger',             ...read, fc.getLedger);
router.get('/statement',          ...read, fc.getStatement);
router.get('/receipt/:paymentId', ...read, fc.getReceipt);

/* ── Exports and class views: Admin and Bursar ── */
router.get('/export',        ...adminBursar, sid, fc.exportCSV);
router.get('/export-class',  ...adminBursar, fc.exportClassCSV);
router.get('/class-summary', ...adminBursar, fc.getClassSummary);

/* ── Writes ── */
router.post('/pay',         ...adminBursar, sid, fc.recordPayment);
router.post('/pay-all',     ...adminBursar, sid, fc.payAll);
router.post('/charge',      ...adminBursar, sid, fc.addCharge);
router.post('/bulk-charge', ...adminBursar, fc.bulkCharge);
router.post('/adjustment',  ...adminOnly,   sid, fc.addAdjustment);

module.exports = router;
