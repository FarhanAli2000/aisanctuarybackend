const mongoose = require('mongoose');

// A quiz is a picture the teacher shares with everyone in one class, plus the total marks.
const quizSchema = new mongoose.Schema(
  {
    teacher: { type: mongoose.Schema.Types.ObjectId, ref: 'TeacherProfile', required: true },
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    imageUrl: { type: String, required: true },
    totalMarks: { type: Number, required: true, min: 1 },
  },
  { timestamps: true }
);

quizSchema.index({ teacher: 1, course: 1, createdAt: -1 });

module.exports = mongoose.model('Quiz', quizSchema);
