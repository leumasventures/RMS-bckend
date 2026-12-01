'use strict';

const express = require('express');
const ac = require('../controllers/archiveController');
const { authenticate, authorize } = require('../middleware/auth');

const router = express.Router();

/* Student IDs look like SAHARCO/20260521/0011 and contain "/".  If a client sends
   them unencoded the URL has extra path segments and no route matches (404).
   Re-encode the ID into a single segment before routing, so both
   /students/SAHARCO%2F20260521%2F0011/restore  and
   /students/SAHARCO/20260521/0011/restore      work. */
router.use((req, _res, next) => {
  const m = req.url.match(/^\/(students|staff)\/(.+?)(\/restore)?(\?.*)?$/);
  if (m) {
    const [, kind, rest, restore = '', query = ''] = m;
    if (rest.includes('/') && rest !== 'export/csv') {
      req.url = `/${kind}/${encodeURIComponent(rest)}${restore}${query}`;
    }
  }
  next();
});

// Authentication and authorization
router.use(authenticate);

const admin = authorize('Admin');

/* -------------------------------------------------------------------------- */
/* ARCHIVE STATISTICS                                                         */
/* -------------------------------------------------------------------------- */

router.get('/stats', ac.getStats);

/* -------------------------------------------------------------------------- */
/* STUDENT ARCHIVE                                                            */
/* -------------------------------------------------------------------------- */

// View archived students
router.get('/students', ac.getAllStudents);

// View individual archived student and historical results
router.get('/students/:id', ac.getOneStudent);

// Export archived students
router.get('/students/export/csv', admin, ac.exportStudentsCSV);

// Archive student
router.post('/students/:studentId', admin, ac.archiveStudent);

// Restore student
router.delete('/students/:id/restore', admin, ac.restoreStudent);

// Repair: archived students that are still active / whose data has not moved
router.post('/repair', admin, ac.repairArchive);

/* -------------------------------------------------------------------------- */
/* STAFF ARCHIVE                                                              */
/* -------------------------------------------------------------------------- */

// View archived staff
router.get('/staff', ac.getAllStaff);

// View individual archived staff
router.get('/staff/:id', ac.getOneStaff);

// Export archived staff
router.get('/staff/export/csv', admin, ac.exportStaffCSV);

// Archive staff
router.post('/staff/:staffId', admin, ac.archiveStaff);

// Restore staff
router.delete('/staff/:id/restore', admin, ac.restoreStaff);

/* -------------------------------------------------------------------------- */
/* EXPORT ROUTER                                                              */
/* -------------------------------------------------------------------------- */

module.exports = router;