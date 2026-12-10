const fs = require('fs');
const path = require('path');
const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Quiz = require('../models/Quiz');
const QuizResult = require('../models/QuizResult');
const ClassEvalMode = require('../models/ClassEvalMode');
const TeacherProfile = require('../models/TeacherProfile');
const StudentProfile = require('../models/StudentProfile');
const Enrollment = require('../models/Enrollment');
const Course = require('../models/Course');

const myTeacher = (user) => TeacherProfile.findOne({ user: user._id });

const teachesCourse = (teacherId, courseId) =>
  Enrollment.exists({ teacher: teacherId, course: courseId, status: { $ne: 'dropped' } });

const classStudents = async (teacherId, courseId) => {
  const rows = await Enrollment.find({ teacher: teacherId, course: courseId, status: { $ne: 'dropped' } })
    .populate({ path: 'student', populate: { path: 'user', select: 'name' } })
    .lean();
  const seen = new Map();
  rows.forEach((row) => {
    const id = String(row.student?._id || '');
    if (!id || seen.has(id)) return;
    seen.set(id, { studentId: row.student._id, name: row.student.user?.name || 'Student' });
  });
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
};

// @desc    Quizzes the viewer may see, plus (for a teacher) how each class is evaluated
// @route   GET /api/quizzes
// @access  Private/Teacher, Student, Admin, Founder
const listQuizzes = asyncHandler(async (req, res) => {
  if (req.user.role === 'student') {
    const profile = await StudentProfile.findOne({ user: req.user._id }).select('_id');
    if (!profile) return res.json({ success: true, data: [] });
    const enrollments = await Enrollment.find({ student: profile._id, status: { $ne: 'dropped' } })
      .select('course teacher')
      .lean();
    const pairs = new Set(enrollments.map((en) => `${en.teacher}:${en.course}`));
    const quizzes = await Quiz.find({
      teacher: { $in: enrollments.map((en) => en.teacher) },
      course: { $in: enrollments.map((en) => en.course) },
    })
      .populate('course', 'title')
      .sort({ createdAt: -1 })
      .lean();
    const mine = quizzes.filter((quiz) => quiz.course && pairs.has(`${quiz.teacher}:${quiz.course._id}`));
    const results = await QuizResult.find({ quiz: { $in: mine.map((q) => q._id) }, student: profile._id }).lean();
    const markByQuiz = new Map(results.map((r) => [String(r.quiz), r.marks]));
    return res.json({
      success: true,
      data: mine.map((quiz) => ({
        id: quiz._id,
        title: quiz.title,
        courseTitle: quiz.course?.title || '',
        imageUrl: quiz.imageUrl,
        totalMarks: quiz.totalMarks,
        myMarks: markByQuiz.has(String(quiz._id)) ? markByQuiz.get(String(quiz._id)) : null,
        createdAt: quiz.createdAt,
      })),
    });
  }

  const teacher = req.user.role === 'teacher' ? await myTeacher(req.user) : null;
  if (req.user.role === 'teacher' && !teacher) return res.json({ success: true, classes: [], quizzes: [] });

  const quizFilter = teacher ? { teacher: teacher._id } : {};
  const quizzes = await Quiz.find(quizFilter).populate('course', 'title').sort({ createdAt: -1 }).lean();
  const results = await QuizResult.find({ quiz: { $in: quizzes.map((q) => q._id) } }).lean();
  const marksByQuiz = new Map();
  results.forEach((row) => {
    const key = String(row.quiz);
    if (!marksByQuiz.has(key)) marksByQuiz.set(key, []);
    marksByQuiz.get(key).push({ studentId: row.student, marks: row.marks });
  });

  const enrollmentFilter = teacher ? { teacher: teacher._id, status: { $ne: 'dropped' } } : { status: { $ne: 'dropped' } };
  const enrollments = await Enrollment.find(enrollmentFilter).populate('course', 'title').select('course teacher').lean();
  const classMap = new Map();
  enrollments.forEach((en) => {
    const courseId = String(en.course?._id || en.course);
    if (!classMap.has(courseId)) {
      classMap.set(courseId, { courseId: en.course?._id || en.course, courseTitle: en.course?.title || 'Class', teacherId: en.teacher });
    }
  });

  const modeFilter = teacher ? { teacher: teacher._id } : {};
  const modes = await ClassEvalMode.find(modeFilter).lean();
  const modeByClass = new Map(modes.map((m) => [`${m.teacher}:${m.course}`, m.mode]));

  const classes = [];
  for (const item of classMap.values()) {
    const owner = teacher ? teacher._id : item.teacherId;
    classes.push({
      courseId: item.courseId,
      courseTitle: item.courseTitle,
      mode: modeByClass.get(`${owner}:${item.courseId}`) || 'rating',
      students: teacher ? await classStudents(teacher._id, item.courseId) : [],
    });
  }
  classes.sort((a, b) => a.courseTitle.localeCompare(b.courseTitle));

  res.json({
    success: true,
    classes,
    quizzes: quizzes.map((quiz) => ({
      id: quiz._id,
      courseId: quiz.course?._id || quiz.course,
      courseTitle: quiz.course?.title || '',
      title: quiz.title,
      imageUrl: quiz.imageUrl,
      totalMarks: quiz.totalMarks,
      createdAt: quiz.createdAt,
      marks: marksByQuiz.get(String(quiz._id)) || [],
    })),
  });
});

// @desc    Teacher picks rating or quiz for one class. Only the chosen one counts in the score.
// @route   PUT /api/quizzes/mode
// @access  Private/Teacher
const setMode = asyncHandler(async (req, res) => {
  const teacher = await myTeacher(req.user);
  const { courseId, mode } = req.body;
  if (!teacher || !mongoose.isValidObjectId(courseId) || !['rating', 'quiz'].includes(mode)) {
    res.status(400);
    throw new Error('Choose rating or quiz for one of your classes');
  }
  if (!(await teachesCourse(teacher._id, courseId))) {
    res.status(403);
    throw new Error('You can only set this for a class you teach');
  }
  const saved = await ClassEvalMode.findOneAndUpdate(
    { teacher: teacher._id, course: courseId },
    { teacher: teacher._id, course: courseId, mode },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  res.json({ success: true, data: { courseId: saved.course, mode: saved.mode } });
});

// @desc    Add a quiz picture and its total marks for one class
// @route   POST /api/quizzes
// @access  Private/Teacher
const createQuiz = asyncHandler(async (req, res) => {
  const teacher = await myTeacher(req.user);
  const cleanup = () => {
    if (req.file?.path) fs.unlink(req.file.path, () => {});
  };
  if (!teacher) {
    cleanup();
    res.status(403);
    throw new Error('Only a teacher can add a quiz');
  }
  if (!req.file) {
    res.status(400);
    throw new Error('Add a picture of the quiz');
  }
  const title = String(req.body.title || '').trim();
  const totalMarks = Number(req.body.totalMarks);
  const { courseId } = req.body;
  if (!title || title.length > 120 || !mongoose.isValidObjectId(courseId) || !Number.isFinite(totalMarks) || totalMarks < 1) {
    cleanup();
    res.status(400);
    throw new Error('A class, a title, a picture and total marks are required');
  }
  const course = await Course.findById(courseId).select('_id');
  if (!course || !(await teachesCourse(teacher._id, courseId))) {
    cleanup();
    res.status(403);
    throw new Error('You can only add a quiz to a class you teach');
  }
  let quiz;
  try {
    quiz = await Quiz.create({
      teacher: teacher._id,
      course: courseId,
      title,
      imageUrl: `/uploads/${req.file.filename}`,
      totalMarks: Math.round(totalMarks),
    });
  } catch (err) {
    cleanup();
    throw err;
  }
  res.status(201).json({ success: true, data: quiz });
});

// @desc    Enter or change one student's marks on a quiz
// @route   PUT /api/quizzes/:id/marks
// @access  Private/Teacher
const saveMarks = asyncHandler(async (req, res) => {
  const teacher = await myTeacher(req.user);
  const quiz = await Quiz.findById(req.params.id);
  if (!quiz || !teacher || String(quiz.teacher) !== String(teacher._id)) {
    res.status(404);
    throw new Error('Quiz not found');
  }
  const { studentId } = req.body;
  const marks = Number(req.body.marks);
  if (!mongoose.isValidObjectId(studentId) || !Number.isFinite(marks) || marks < 0 || marks > quiz.totalMarks) {
    res.status(400);
    throw new Error(`Marks must be a number from 0 to ${quiz.totalMarks}`);
  }
  const enrolled = await Enrollment.exists({
    teacher: teacher._id,
    course: quiz.course,
    student: studentId,
    status: { $ne: 'dropped' },
  });
  if (!enrolled) {
    res.status(403);
    throw new Error('That student is not in this class');
  }
  const saved = await QuizResult.findOneAndUpdate(
    { quiz: quiz._id, student: studentId },
    { quiz: quiz._id, student: studentId, marks },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  res.json({ success: true, data: { studentId: saved.student, marks: saved.marks } });
});

// @desc    Remove a quiz and the marks entered for it
// @route   DELETE /api/quizzes/:id
// @access  Private/Teacher
const deleteQuiz = asyncHandler(async (req, res) => {
  const teacher = await myTeacher(req.user);
  const quiz = await Quiz.findById(req.params.id);
  if (!quiz || !teacher || String(quiz.teacher) !== String(teacher._id)) {
    res.status(404);
    throw new Error('Quiz not found');
  }
  await QuizResult.deleteMany({ quiz: quiz._id });
  const filename = String(quiz.imageUrl || '').split('/').pop();
  if (filename) {
    fs.unlink(path.join(__dirname, '..', process.env.UPLOAD_DIR || 'uploads', filename), () => {});
  }
  await quiz.deleteOne();
  res.json({ success: true });
});

module.exports = { listQuizzes, setMode, createQuiz, saveMarks, deleteQuiz };
