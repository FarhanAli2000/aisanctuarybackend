const mongoose = require('mongoose');

// Older evaluations hold four ratings; new ones hold one star (`overall`), so the four are only
// required when there is no star.
function noStar() {
  return this.ratings?.overall == null;
}
const rating = { type: Number, min: 1, max: 5, required: noStar };

// A teacher's evaluation of one student in one class (enrollment). A student can be evaluated more than
// once in the same class (e.g. every month); the latest one counts towards the performance score.
// "Assignments / quizzes" is either a 1-5 rating, or (assignmentsSource 'quiz') taken from the student's
// quiz marks in that class, which keeps following the marks as the teacher adds them.
const studentEvaluationSchema = new mongoose.Schema(
  {
    enrollment: { type: mongoose.Schema.Types.ObjectId, ref: 'Enrollment', required: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentProfile', required: true },
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
    teacher: { type: mongoose.Schema.Types.ObjectId, ref: 'TeacherProfile', required: true },
    ratings: {
      overall: { type: Number, min: 1, max: 5 },
      skills: rating,
      participation: rating,
      assignments: {
        type: Number,
        min: 1,
        max: 5,
        required() {
          return this.assignmentsSource !== 'quiz' && this.ratings?.overall == null;
        },
      },
      behaviour: rating,
    },
    assignmentsSource: { type: String, enum: ['rating', 'quiz'], default: 'rating' },
    comment: { type: String, trim: true, maxlength: 500, default: '' },
  },
  { timestamps: true }
);

studentEvaluationSchema.index({ student: 1, createdAt: -1 });
studentEvaluationSchema.index({ enrollment: 1, createdAt: -1 });
studentEvaluationSchema.index({ teacher: 1 });

module.exports = mongoose.model('StudentEvaluation', studentEvaluationSchema);
