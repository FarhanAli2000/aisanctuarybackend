const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const StudentProfile = require('../models/StudentProfile');
const TeacherProfile = require('../models/TeacherProfile');
const Enrollment = require('../models/Enrollment');
const StudentEvaluation = require('../models/StudentEvaluation');
const StudentPlacement = require('../models/StudentPlacement');
const PerformanceSetting = require('../models/PerformanceSetting');
const Quiz = require('../models/Quiz');
const QuizResult = require('../models/QuizResult');
const { attendanceTotalsByEnrollment } = require('../utils/attendanceStats');
const {
  DEFAULT_WEIGHTS,
  REGULAR_WEIGHTS,
  RATING_KEYS,
  evaluationAverage,
  normaliseWeights,
  overallScore,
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
  const [students, enrollments, evaluations, placements] = await Promise.all([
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

  const courseIds = [...new Set(enrollments.map((en) => String(en.course?._id || en.course)).filter(Boolean))];
  const [quizzes, quizResults] = await Promise.all([
    Quiz.find({ course: { $in: courseIds } }).lean(),
    QuizResult.find({ student: { $in: studentIds } }).lean(),
  ]);
  const quizzesByClass = new Map();
  quizzes.forEach((quiz) => {
    const key = `${quiz.teacher}:${quiz.course}`;
    if (!quizzesByClass.has(key)) quizzesByClass.set(key, []);
    quizzesByClass.get(key).push(quiz);
  });
  const markByQuizStudent = new Map(quizResults.map((row) => [`${row.quiz}:${row.student}`, row.marks]));

  // A student's quizzes in one class. Only quizzes the teacher has marked count; out of 10, and the same on 1-5.
  const quizSummary = (en, sid) => {
    const list = quizzesByClass.get(`${en.teacher?._id || en.teacher}:${en.course?._id || en.course}`) || [];
    const marked = list
      .map((quiz) => ({ quiz, mark: markByQuizStudent.get(`${quiz._id}:${sid}`) }))
      .filter((row) => row.mark != null && row.quiz.totalMarks > 0);
    if (!marked.length) return { quizzes: list.length, marked: 0, outOf10: null, outOf5: null, markSum: 0 };
    const markSum = marked.reduce((sum, row) => sum + Math.min(1, row.mark / row.quiz.totalMarks), 0);
    const share = markSum / marked.length;
    return { quizzes: list.length, marked: marked.length, outOf10: round1(share * 10), outOf5: share * 5, markSum };
  };

  // The ratings an evaluation stands for. Quiz marks now count as their own part of the score, so an
  // older evaluation that took "assignments / quizzes" from quiz marks uses only its other three ratings.
  const effectiveRatings = (ev) => {
    if (ev.assignmentsSource !== 'quiz') return ev.ratings;
    const { assignments, ...rest } = ev.ratings || {};
    return rest;
  };

  const evalView = (ev, courseTitle, quiz) => {
    const ratings = effectiveRatings(ev, quiz);
    return {
      id: ev._id,
      enrollmentId: ev.enrollment,
      courseTitle,
      teacherName: ev.teacher?.user?.name || '',
      ratings: { ...ratings, assignments: ratings.assignments == null ? null : round1(ratings.assignments) },
      assignmentsSource: ev.assignmentsSource || 'rating',
      average: round1(evaluationAverage(ratings)),
      comment: ev.comment || '',
      createdAt: ev.createdAt,
    };
  };

  return students.map((s) => {
    const sid = String(s._id);
    const own = enrollmentsByStudent.get(sid) || [];

    const history = [];

    const enrollmentRows = own.map((en) => {
      const t = totals.get(String(en._id));
      const evs = evalsByEnrollment.get(String(en._id)) || [];
      const latest = evs[0] || null;
      const isMine = teacherId ? String(en.teacher?._id || en.teacher) === teacherId : false;
      const quiz = quizSummary(en, sid);
      if (withHistory && (!teacherId || isMine)) evs.forEach((ev) => history.push(evalView(ev, en.course?.title || '', quiz)));
      return {
        id: en._id,
        courseId: en.course?._id,
        courseTitle: en.course?.title || '',
        status: en.status,
        teacherName: en.teacher?.user?.name || '',
        attendancePercent: t && t.total > 0 ? round1((t.present / t.total) * 100) : null,
        sessions: t ? t.total : 0,
        present: t ? t.present : 0,
        quiz: {
          quizzes: quiz.quizzes,
          marked: quiz.marked,
          outOf10: quiz.outOf10,
          outOf5: quiz.outOf5 == null ? null : round1(quiz.outOf5),
          markSum: quiz.markSum,
        },
        evalAverage: latest ? round1(evaluationAverage(effectiveRatings(latest))) : null,
        lastRatedAt: latest ? latest.createdAt : null,
        latestEvaluation: latest && (!teacherId || isMine) ? evalView(latest, en.course?.title || '', quiz) : null,
        evaluated: Boolean(latest),
        canEvaluate: Boolean(teacherId) && isMine && en.status !== 'dropped',
      };
    });

    const placement = placementByStudent.get(sid) || null;
    // A teacher is scored only on the classes they teach. Everyone else uses every class.
    const scoped = teacherId ? enrollmentRows.filter((e) => e.canEvaluate) : enrollmentRows;
    const studying = scoped.some((e) => e.status === 'active');
    const scopedSessions = scoped.reduce((sum, e) => sum + (e.sessions || 0), 0);
    const scopedPresent = scoped.reduce((sum, e) => sum + (e.present || 0), 0);
    const ratedScoped = scoped.filter((e) => e.evalAverage != null);
    const evaluationAvg = ratedScoped.length
      ? ratedScoped.reduce((sum, e) => sum + e.evalAverage, 0) / ratedScoped.length
      : null;
    // Quiz part: every marked quiz across these classes counts the same.
    const quizMarked = scoped.reduce((sum, e) => sum + (e.quiz?.marked || 0), 0);
    const quizMarkSum = scoped.reduce((sum, e) => sum + (e.quiz?.markSum || 0), 0);
    const quizPercent = quizMarked > 0 ? (quizMarkSum / quizMarked) * 100 : null;

    const result = overallScore({
      attendance: { present: scopedPresent, total: scopedSessions },
      enrollments: scoped,
      evaluationAvg,
      quizPercent,
      placementStatus: placement?.status || 'not_yet',
      studying,
    });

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
      attendance: { percent: scopedSessions > 0 ? round1((scopedPresent / scopedSessions) * 100) : null, sessions: scopedSessions },
      evaluationAverage: evaluationAvg == null ? null : round1(evaluationAvg),
      quiz: { percent: quizPercent == null ? null : round1(quizPercent), marked: quizMarked },
      includesJob: !studying && scoped.some((e) => e.status === 'completed'),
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

// @desc    Performance of ACTIVE students. Score is attendance 40% + quiz marks 35% + teacher's star 25%.
//          Job is not part of this score. A teacher is reminded only about their own classes.
// @route   GET /api/performance/active
// @access  Private/Admin, Founder, Teacher
const getActivePerformance = asyncHandler(async (req, res) => {
  const { teacher, ids } = await activeStudentIds(req.user);
  const rows = await buildRows(ids, { teacher });

  const data = rows.map((row) => {
    const current = row.enrollments.filter((e) => e.status === 'active' && (!teacher || e.canEvaluate));
    const now = Date.now();
    const enrollmentsOut = current.map((e) => {
      const last = e.lastRatedAt ? new Date(e.lastRatedAt).getTime() : null;
      const daysSince = last == null ? null : Math.floor((now - last) / DAY_MS);
      return { ...e, daysSinceRating: daysSince, ratingDue: last == null || daysSince >= RATING_REMINDER_DAYS };
    });
    const due = enrollmentsOut.filter((e) => e.ratingDue && (!teacher || e.canEvaluate)).length;
    const lastRated = enrollmentsOut.filter((e) => e.daysSinceRating != null).map((e) => e.daysSinceRating);
    return {
      studentId: row.studentId,
      name: row.name,
      email: row.email,
      attendance: row.attendance,
      evaluationAverage: row.evaluationAverage,
      quiz: row.quiz,
      includesJob: false,
      unrated: current.filter((e) => e.evalAverage == null).length,
      due,
      daysSinceRating: lastRated.length ? Math.min(...lastRated) : null,
      score: row.score,
      band: row.band,
      enrollments: enrollmentsOut,
    };
  });
  res.json({
    success: true,
    count: data.length,
    weights: REGULAR_WEIGHTS,
    reminderDays: RATING_REMINDER_DAYS,
    dueStudents: data.filter((r) => r.due > 0).length,
    data,
  });
});

// @desc    The logged-in student's own performance (score and attendance, no ratings or comments).
//          Still studying: attendance 40%, quiz marks 35%, teacher's star 25%.
//          Finished every class: attendance 30%, quiz 25%, star 25%, job 20%.
// @route   GET /api/performance/me
// @access  Private/Student
const getMyPerformance = asyncHandler(async (req, res) => {
  const profile = await StudentProfile.findOne({ user: req.user._id }).select('_id').lean();
  if (!profile) return res.json({ success: true, data: { score: null, band: 'new', attendance: { percent: null, sessions: 0 } } });
  const [row] = await buildRows([profile._id]);
  if (!row || (row.counts.active === 0 && row.counts.completed === 0)) {
    return res.json({ success: true, data: { score: null, band: 'new', attendance: { percent: null, sessions: 0 } } });
  }
  res.json({
    success: true,
    data: {
      score: row.score,
      band: row.band,
      overall: Boolean(row.includesJob),
      attendance: row.attendance,
      quiz: row.quiz,
    },
  });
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

const parseRatings = (input = {}, assignmentsSource = 'rating') => {
  const out = {};
  for (const key of RATING_KEYS) {
    if (key === 'assignments' && assignmentsSource === 'quiz') continue;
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
  // New form: one star (1-5). The older four-rating form is still accepted.
  const hasStar = req.body.star !== undefined && req.body.star !== null && req.body.star !== '';
  const assignmentsSource = !hasStar && req.body.assignmentsSource === 'quiz' ? 'quiz' : 'rating';

  if (!enrollmentId || !mongoose.isValidObjectId(enrollmentId)) {
    res.status(400);
    throw new Error('Select the class to evaluate');
  }
  let parsed;
  if (hasStar) {
    const star = Number(req.body.star);
    parsed = Number.isInteger(star) && star >= 1 && star <= 5 ? { overall: star } : null;
  } else {
    parsed = parseRatings(ratings, assignmentsSource);
  }
  if (!parsed) {
    res.status(400);
    throw new Error(hasStar ? 'Give a star rating from 1 to 5' : 'Give every rating a value from 1 to 5');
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
    assignmentsSource,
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
