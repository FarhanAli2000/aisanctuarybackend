const mongoose = require('mongoose');

// Every quiz is marked out of 10. In a teacher's evaluation it can stand in for the
// "assignments / quizzes" rating, mapped to 1-5 (marks / 10 * 5).
const QUIZ_TOTAL_MARKS = 10;

// A quiz is a picture the teacher shares with everyone in one class.
const quizSchema = new mongoose.Schema(
  {
    teacher: { type: mongoose.Schema.Types.ObjectId, ref: 'TeacherProfile', required: true },
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    imageUrl: { type: String, required: true },
    totalMarks: { type: Number, default: QUIZ_TOTAL_MARKS, min: 1 },
  },
  { timestamps: true }
);

quizSchema.index({ teacher: 1, course: 1, createdAt: -1 });

module.exports = mongoose.model('Quiz', quizSchema);
module.exports.QUIZ_TOTAL_MARKS = QUIZ_TOTAL_MARKS;
