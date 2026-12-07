const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const StudentProfile = require('../models/StudentProfile');
const TeacherProfile = require('../models/TeacherProfile');
const Enrollment = require('../models/Enrollment');
const StudentEvaluation = require('../models/StudentEvaluation');
const StudentPlacement = require('../models/StudentPlacement');
const PerformanceSetting = require('../models/PerformanceSetting');
const { attendanceTotalsByEnrollment } = require('../utils/attendanceStats');
const {
  DEFAULT_WEIGHTS,
  RATING_KEYS,
  evaluationAverage,
  normaliseWeights,
  computeScore,
} = require('../utils/performanceScore');

const PLACEMENT_STATUSES = ['not_yet', 'looking', 'interview', 'placed'];
const PLACEMENT_TYPES = ['job', 'internship', 'freelance'];

const loadWeights = async () => {
  const doc = await PerformanceSetting.findOne({ key: 'weights' }).lean();
  return normaliseWeights(doc || DEFAULT_WEIGHTS);
};

const myTeacherProfile = async (user) => (user.role === 'teacher' ? TeacherProfile.findOne({ user: user._id }).lean() : null);

const round1 = (n) => Math.round(n * 10) / 10;

// A running class is due for a (new) teacher rating when it was never rated, or not for this many days.
const RATING_REMINDER_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// Builds the performance rows for the given students. `teacher` (a TeacherProfile) is set when a
// teacher is asking: they can evaluate only the classes they teach, and only see evaluations of those.
const buildRows = async (studentIds, { teacher = null, withHistory = false } = {}) => {
  const [students, enrollments, evaluations, placements, weights] = await Promise.all([
    StudentProfile.find({ _id: { $in: studentIds } }).populate('user', 'name email phone').lean(),
    Enrollment.find({ student: { $in: studentIds } })
      .populate('course', 'title')
      .populate({ path: 'teacher', populate: { path: 'user', select: 'name' } })
      .lean(),
    StudentEvaluation.find({ student: { $in: studentIds } })
      .populate({ path: 'teacher', populate: { path: 'user', select: 'name' } })
      .sort({ createdAt: -1 })
      .lean(),
    StudentPlacement.find({ student: { $in: studentIds } }).lean(),
    loadWeights(),
  ]);

  const totals = await attendanceTotalsByEnrollment(enrollments.map((e) => e._id));

  const enrollmentsByStudent = new Map();
  enrollments.forEach((en) => {
    const key = String(en.student);
    if (!enrollmentsByStudent.has(key)) enrollmentsByStudent.set(key, []);
    enrollmentsByStudent.get(key).push(en);
  });

  const evalsByEnrollment = new Map(); // newest first, because of the sort above
  evaluations.forEach((ev) => {
    const key = String(ev.enrollment);
    if (!evalsByEnrollment.has(key)) evalsByEnrollment.set(key, []);
    evalsByEnrollment.get(key).push(ev);
  });

  const placementByStudent = new Map(placements.map((p) => [String(p.student), p]));
  const teacherId = teacher ? String(teacher._id) : null;

  const evalView = (ev, courseTitle) => ({
    id: ev._id,
    enrollmentId: ev.enrollment,
    courseTitle,
    teacherName: ev.teacher?.user?.name || '',
    ratings: ev.ratings,
    average: round1(evaluationAverage(ev.ratings)),
    comment: ev.comment || '',
    createdAt: ev.createdAt,
  });

  return students.map((s) => {
    const sid = String(s._id);
    const own = enrollmentsByStudent.get(sid) || [];

    let present = 0;
    let total = 0;
    const latestAverages = [];
    const history = [];

    const enrollmentRows = own.map((en) => {
      const t = totals.get(String(en._id));
      if (t) {
        present += t.present;
        total += t.total;
      }
      const evs = evalsByEnrollment.get(String(en._id)) || [];
      const latest = evs[0] || null;
      if (latest) latestAverages.push(evaluationAverage(latest.ratings));
      const isMine = teacherId ? String(en.teacher?._id || en.teacher) === teacherId : false;
      if (withHistory && (!teacherId || isMine)) evs.forEach((ev) => history.push(evalView(ev, en.course?.title || '')));
      return {
        id: en._id,
        courseId: en.course?._id,
        courseTitle: en.course?.title || '',
        status: en.status,
        teacherName: en.teacher?.user?.name || '',
        attendancePercent: t && t.total > 0 ? round1((t.present / t.total) * 100) : null,
        sessions: t ? t.total : 0,
        present: t ? t.present : 0,
        evalAverage: latest ? round1(evaluationAverage(latest.ratings)) : null,
        lastRatedAt: latest ? latest.createdAt : null,
        latestEvaluation: latest && (!teacherId || isMine) ? evalView(latest, en.course?.title || '') : null,
        evaluated: Boolean(latest),
        canEvaluate: Boolean(teacherId) && isMine && en.status !== 'dropped',
      };
    });

    const placement = placementByStudent.get(sid) || null;
    const evaluationAvg = latestAverages.length
      ? latestAverages.reduce((a, b) => a + b, 0) / latestAverages.length
      : null;

    const result = computeScore(
      {
        attendance: { present, total },
        enrollments: own,
        evaluationAvg,
        placementStatus: placement?.status || 'not_yet',
      },
      weights
    );

    return {
      studentId: s._id,
      name: s.user?.name || 'Unknown',
      email: s.user?.email || '',
      counts: {
        total: own.length,
        active: own.filter((e) => e.status === 'active').length,
        completed: own.filter((e) => e.status === 'completed').length,
        dropped: own.filter((e) => e.status === 'dropped').length,
      },
      attendance: { percent: total > 0 ? round1((present / total) * 100) : null, sessions: total },
      evaluationAverage: evaluationAvg == null ? null : round1(evaluationAvg),
      placement: placement
        ? {
            status: placement.status,
            type: placement.type,
            company: placement.company,
            role: placement.role,
            date: placement.date,
          }
        : { status: 'not_yet', type: 'job', company: '', role: '', date: null },
      score: result.score,
      band: result.band,
      components: result.components,
      enrollments: enrollmentRows,
      ...(withHistory ? { evaluations: history } : {}),
    };
  });
};

// Which student profiles may this user see? Only students who have completed at least one class.
// Teachers see those of them who are (or were) in one of their own classes.
const visibleStudentIds = async (user) => {
  const completed = (await Enrollment.distinct('student', { status: 'completed' })).map(String);
  if (user.role === 'teacher') {
    const teacher = await myTeacherProfile(user);
    if (!teacher) return { teacher: null, ids: [] };
    const mine = (await Enrollment.distinct('student', { teacher: teacher._id })).map(String);
    return { teacher, ids: mine.filter((id) => completed.includes(id)) };
  }
  return { teacher: null, ids: completed };
};

// @desc    Performance of students who completed at least one class (teachers: their own students)
// @route   GET /api/performance
// @access  Private/Admin, Founder, Teacher
const getPerformance = asyncHandler(async (req, res) => {
  const { teacher, ids } = await visibleStudentIds(req.user);
  const rows = await buildRows(ids, { teacher });
  const weights = await loadWeights();
  res.json({ success: true, count: rows.length, weights, data: rows });
});

// Active students: the ones the dashboard and the Students page count as active. A teacher sees every
// student in one of their running classes, even if the student's own status was never switched to active.
const activeStudentIds = async (user) => {
  if (user.role === 'teacher') {
    const teacher = await myTeacherProfile(user);
    if (!teacher) return { teacher: null, ids: [] };
    const mine = (await Enrollment.distinct('student', { teacher: teacher._id, status: 'active' })).map(String);
    return { teacher, ids: mine };
  }
  const running = await Enrollment.distinct('student', { status: 'active' });
  const filter = {
    $or: [
      { enrollmentStatus: 'active' },
      { enrollmentStatus: { $in: ['inactive', 'completed'] }, _id: { $in: running } },
    ],
  };
  const all = (await StudentProfile.distinct('_id', filter)).map(String);
  return { teacher: null, ids: all };
};

// @desc    Performance of ACTIVE students, from their attendance and teacher rating in the classes they
//          are taking now (job and completed-class data are not part of this score)
// @route   GET /api/performance/active
// @access  Private/Admin, Founder, Teacher
const getActivePerformance = asyncHandler(async (req, res) => {
  const { teacher, ids } = await activeStudentIds(req.user);
  const rows = await buildRows(ids, { teacher });
  const weights = await loadWeights();
  // Only attendance and teacher rating count here, in the same proportion as in the main score.
  const w = weights.attendance + weights.evaluation > 0
    ? { attendance: weights.attendance, evaluation: weights.evaluation }
    : { attendance: 1, evaluation: 1 };

  const data = rows.map((row) => {
    // A teacher scores only the classes they teach. Other teachers' classes stay out of this number.
    const current = row.enrollments.filter((e) => e.status === 'active' && (!teacher || e.canEvaluate));
    const sessions = current.reduce((sum, e) => sum + (e.sessions || 0), 0);
    const present = current.reduce((sum, e) => sum + (e.present || 0), 0);
    const rated = current.filter((e) => e.evalAverage != null);
    // Reminder: which running classes need a rating now. A teacher is only reminded about their own classes.
    const now = Date.now();
    const enrollmentsOut = current.map((e) => {
      const last = e.lastRatedAt ? new Date(e.lastRatedAt).getTime() : null;
      const daysSince = last == null ? null : Math.floor((now - last) / DAY_MS);
      return { ...e, daysSinceRating: daysSince, ratingDue: last == null || daysSince >= RATING_REMINDER_DAYS };
    });
    const due = enrollmentsOut.filter((e) => e.ratingDue && (!teacher || e.canEvaluate)).length;
    const lastRated = enrollmentsOut.filter((e) => e.daysSinceRating != null).map((e) => e.daysSinceRating);
    const rating = rated.length ? rated.reduce((sum, e) => sum + e.evalAverage, 0) / rated.length : null;
    const result = computeScore(
      { attendance: { present, total: sessions }, enrollments: [], evaluationAvg: rating, placementStatus: 'not_yet' },
      { attendance: w.attendance, classes: 0, evaluation: w.evaluation, placement: 0 }
    );
    return {
      studentId: row.studentId,
      name: row.name,
      email: row.email,
      attendance: { percent: sessions > 0 ? round1((present / sessions) * 100) : null, sessions },
      evaluationAverage: rating == null ? null : round1(rating),
      unrated: current.length - rated.length,
      due,
      daysSinceRating: lastRated.length ? Math.min(...lastRated) : null,
      score: result.score,
      band: result.band,
      enrollments: enrollmentsOut,
    };
  });
  res.json({ success: true, count: data.length, weights: w, reminderDays: RATING_REMINDER_DAYS, dueStudents: data.filter((r) => r.due > 0).length, data });
});

// @desc    The logged-in student's own performance (score, band, attendance only: no ratings or comments).
//          Running classes: attendance + teacher rating. Finished all classes: the overall score.
// @route   GET /api/performance/me
// @access  Private/Student
const getMyPerformance = asyncHandler(async (req, res) => {
  const profile = await StudentProfile.findOne({ user: req.user._id }).select('_id').lean();
  if (!profile) return res.json({ success: true, data: { score: null, band: 'new', attendance: { percent: null, sessions: 0 } } });
  const [row] = await buildRows([profile._id]);
  const weights = await loadWeights();
  const w = weights.attendance + weights.evaluation > 0
    ? { attendance: weights.attendance, evaluation: weights.evaluation }
    : { attendance: 1, evaluation: 1 };
  const current = (row ? row.enrollments : []).filter((e) => e.status === 'active');
  if (!current.length) {
    // No running class: a student who has finished classes sees the overall score (attendance, classes, ratings, placement)
    if (row && row.counts.completed > 0) {
      return res.json({ success: true, data: { score: row.score, band: row.band, overall: true, attendance: row.attendance } });
    }
    return res.json({ success: true, data: { score: null, band: 'new', attendance: { percent: null, sessions: 0 } } });
  }
  const sessions = current.reduce((sum, e) => sum + (e.sessions || 0), 0);
  const present = current.reduce((sum, e) => sum + (e.present || 0), 0);
  const rated = current.filter((e) => e.evalAverage != null);
  const rating = rated.length ? rated.reduce((sum, e) => sum + e.evalAverage, 0) / rated.length : null;
  const result = computeScore(
    { attendance: { present, total: sessions }, enrollments: [], evaluationAvg: rating, placementStatus: 'not_yet' },
    { attendance: w.attendance, classes: 0, evaluation: w.evaluation, placement: 0 }
  );
  res.json({ success: true, data: { score: result.score, band: result.band, attendance: { percent: sessions > 0 ? round1((present / sessions) * 100) : null, sessions } } });
});

// @desc    One student's performance with the full evaluation history
// @route   GET /api/performance/:studentId
// @access  Private/Admin, Founder, Teacher
const getStudentPerformance = asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  if (!mongoose.isValidObjectId(studentId)) {
    res.status(400);
    throw new Error('Invalid student');
  }
  const { teacher, ids } = await visibleStudentIds(req.user);
  if (!ids.some((id) => String(id) === studentId)) {
    res.status(404);
    throw new Error('Student not found');
  }
  const [row] = await buildRows([studentId], { teacher, withHistory: true });
  res.json({ success: true, data: row });
});

const parseRatings = (input = {}) => {
  const out = {};
  for (const key of RATING_KEYS) {
    const n = Number(input[key]);
    if (!Number.isInteger(n) || n < 1 || n > 5) return null;
    out[key] = n;
  }
  return out;
};

// @desc    A teacher evaluates a student in one of their classes
// @route   POST /api/performance/evaluations
// @access  Private/Teacher
const createEvaluation = asyncHandler(async (req, res) => {
  const { enrollment: enrollmentId, ratings, comment } = req.body;

  if (!enrollmentId || !mongoose.isValidObjectId(enrollmentId)) {
    res.status(400);
    throw new Error('Select the class to evaluate');
  }
  const parsed = parseRatings(ratings);
  if (!parsed) {
    res.status(400);
    throw new Error('Give every rating a value from 1 to 5');
  }
  if (comment && String(comment).length > 500) {
    res.status(400);
    throw new Error('Comment can be at most 500 characters');
  }

  const teacher = await myTeacherProfile(req.user);
  const enrollment = await Enrollment.findById(enrollmentId);
  if (!enrollment || !teacher || String(enrollment.teacher) !== String(teacher._id)) {
    res.status(403);
    throw new Error('You can only evaluate students of your own classes');
  }
  if (enrollment.status === 'dropped') {
    res.status(400);
    throw new Error('This student has dropped the class');
  }

  const evaluation = await StudentEvaluation.create({
    enrollment: enrollment._id,
    student: enrollment.student,
    course: enrollment.course,
    teacher: teacher._id,
    ratings: parsed,
    comment: comment ? String(comment).trim() : '',
  });

  res.status(201).json({ success: true, data: evaluation });
});

// @desc    Set a student's job / placement status
// @route   PUT /api/performance/placement/:studentId
// @access  Private/Admin, Teacher (for their own students)
const savePlacement = asyncHandler(async (req, res) => {
  const { studentId } = req.params;
  const { status, type, company, role, date } = req.body;

  if (!mongoose.isValidObjectId(studentId) || !(await StudentProfile.exists({ _id: studentId }))) {
    res.status(404);
    throw new Error('Student not found');
  }
  if (req.user.role === 'teacher') {
    const teacher = await myTeacherProfile(req.user);
    const teaches = teacher && (await Enrollment.exists({ student: studentId, teacher: teacher._id }));
    if (!teaches) {
      res.status(403);
      throw new Error('You can only update students of your own classes');
    }
  }
  if (!PLACEMENT_STATUSES.includes(status)) {
    res.status(400);
    throw new Error('Choose a valid job status');
  }
  if (type && !PLACEMENT_TYPES.includes(type)) {
    res.status(400);
    throw new Error('Choose job, internship or freelance');
  }
  let when = null;
  if (date) {
    when = new Date(date);
    if (Number.isNaN(when.getTime())) {
      res.status(400);
      throw new Error('Invalid date');
    }
  }

  const placement = await StudentPlacement.findOneAndUpdate(
    { student: studentId },
    {
      status,
      type: type || 'job',
      company: company ? String(company).trim().slice(0, 120) : '',
      role: role ? String(role).trim().slice(0, 120) : '',
      date: when,
      updatedBy: req.user._id,
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  res.json({ success: true, data: placement });
});

// @desc    Score weights
// @route   GET /api/performance/settings
// @access  Private/Admin, Founder, Teacher
const getSettings = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await loadWeights() });
});

// @desc    Change score weights
// @route   PUT /api/performance/settings
// @access  Private/Admin
const updateSettings = asyncHandler(async (req, res) => {
  const next = {};
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const n = Number(req.body[key]);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      res.status(400);
      throw new Error('Each weight must be a number from 0 to 100');
    }
    next[key] = n;
  }
  if (Object.values(next).every((n) => n === 0)) {
    res.status(400);
    throw new Error('At least one weight must be above 0');
  }
  await PerformanceSetting.findOneAndUpdate({ key: 'weights' }, { key: 'weights', ...next }, { upsert: true, new: true, setDefaultsOnInsert: true });
  res.json({ success: true, data: next });
});

module.exports = {
  getPerformance,
  getActivePerformance,
  getMyPerformance,
  getStudentPerformance,
  createEvaluation,
  savePlacement,
  getSettings,
  updateSettings,
};
