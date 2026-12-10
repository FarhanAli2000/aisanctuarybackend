const mongoose = require('mongoose');

// How a teacher scores one class: the 1-5 rating, or quiz marks. One of the two counts.
const classEvalModeSchema = new mongoose.Schema(
  {
    teacher: { type: mongoose.Schema.Types.ObjectId, ref: 'TeacherProfile', required: true },
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
    mode: { type: String, enum: ['rating', 'quiz'], default: 'rating' },
  },
  { timestamps: true }
);

classEvalModeSchema.index({ teacher: 1, course: 1 }, { unique: true });

module.exports = mongoose.model('ClassEvalMode', classEvalModeSchema);
