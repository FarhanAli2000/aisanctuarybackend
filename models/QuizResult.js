const mongoose = require('mongoose');

// Marks a teacher enters by hand for one student on one quiz.
const quizResultSchema = new mongoose.Schema(
  {
    quiz: { type: mongoose.Schema.Types.ObjectId, ref: 'Quiz', required: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentProfile', required: true },
    marks: { type: Number, required: true, min: 0 },
  },
  { timestamps: true }
);

quizResultSchema.index({ quiz: 1, student: 1 }, { unique: true });

module.exports = mongoose.model('QuizResult', quizResultSchema);
