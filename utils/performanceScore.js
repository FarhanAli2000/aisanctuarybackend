// Student performance score (0-100). Pure functions, no database access, so they are easy to test.
//
// Regular students (still in a class) — three parts, always all of them:
//   Courses     20%  (completed courses count fully, a course still running counts as half)
//   Attendance  40%  attendance % across those courses
//   Evaluation  40%  teachers' ratings (1-5) as a % of 5. Not rated yet counts as 0.
//
// Completed students (no class still running) add job / placement at 20%, and attendance and
// evaluation move to 30% each. Courses stay at 20%.
//   Placement   placed = 100, interview = 50, otherwise 0
//
// A student with no attendance, no rating and no finished course has no score yet.

const DEFAULT_WEIGHTS = { attendance: 40, classes: 20, evaluation: 40, placement: 0 };
const REGULAR_WEIGHTS = { attendance: 40, classes: 20, evaluation: 40, placement: 0 };
const COMPLETED_WEIGHTS = { attendance: 30, classes: 20, evaluation: 30, placement: 20 };
const PLACEMENT_POINTS = { placed: 100, interview: 50, looking: 0, not_yet: 0 };
const RATING_KEYS = ['skills', 'participation', 'assignments', 'behaviour'];

const round1 = (n) => Math.round(n * 10) / 10;

const evaluationAverage = (ratings = {}) => {
  const values = RATING_KEYS.map((k) => Number(ratings[k])).filter((n) => Number.isFinite(n));
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
};

const normaliseWeights = (raw = {}) => {
  const out = {};
  Object.keys(DEFAULT_WEIGHTS).forEach((k) => {
    const n = Number(raw[k]);
    out[k] = Number.isFinite(n) && n >= 0 ? n : DEFAULT_WEIGHTS[k];
  });
  return out;
};

const bandOf = (score, hasEvidence) => {
  if (!hasEvidence || score == null) return 'new';
  if (score >= 75) return 'excellent';
  if (score >= 50) return 'good';
  return 'needs_attention';
};

/**
 * @param {object} input
 * @param {{present:number,total:number}|null} input.attendance
 * @param {Array<{status:string}>} input.enrollments
 * @param {number|null} input.evaluationAvg   average rating 1-5, or null when never evaluated
 * @param {string} input.placementStatus
 * @param {object} weights
 */
const computeScore = ({ attendance, enrollments = [], evaluationAvg = null, placementStatus = 'not_yet' }, weights, options = {}) => {
  const w = normaliseWeights(weights);

  const attendancePercent = attendance && attendance.total > 0 ? (attendance.present / attendance.total) * 100 : null;

  const total = enrollments.length;
  const completed = enrollments.filter((e) => e.status === 'completed').length;
  const active = enrollments.filter((e) => e.status === 'active').length;
  const classesScore = total > 0 ? ((completed + 0.5 * active) / total) * 100 : null;

  const evaluationScore = evaluationAvg == null ? null : (evaluationAvg / 5) * 100;
  const placementScore = PLACEMENT_POINTS[placementStatus] ?? 0;

  const parts = {
    attendance: attendancePercent,
    classes: classesScore,
    evaluation: evaluationScore,
    placement: placementScore,
  };

  // No classes held, never rated, and nothing finished: don't invent a number.
  const hasEvidence = attendancePercent != null || evaluationAvg != null || completed > 0;
  if (!hasEvidence) {
    return {
      score: null,
      band: 'new',
      components: Object.fromEntries(Object.keys(parts).map((k) => [k, { score: null, weight: w[k] }])),
    };
  }

  // Keep every weight in the total. A missing rating is 0, not "ignore it and use attendance only".
  if (options.countMissingAsZero) {
    Object.keys(parts).forEach((k) => {
      if (parts[k] == null) parts[k] = 0;
    });
  }

  let weighted = 0;
  let weightSum = 0;
  Object.keys(parts).forEach((k) => {
    if (parts[k] == null || w[k] <= 0) return;
    weighted += parts[k] * w[k];
    weightSum += w[k];
  });
  const score = weightSum > 0 ? round1(weighted / weightSum) : null;

  return {
    score,
    band: bandOf(score, true),
    components: Object.fromEntries(
      Object.keys(parts).map((k) => [k, { score: parts[k] == null ? null : round1(parts[k]), weight: w[k] }])
    ),
  };
};

// Overall score for one student. `studying` means they still have a class running, so job is left out.
const overallScore = ({ attendance, enrollments = [], evaluationAvg = null, placementStatus = 'not_yet', studying = true }) =>
  computeScore(
    { attendance, enrollments, evaluationAvg, placementStatus: studying ? 'not_yet' : placementStatus },
    studying ? REGULAR_WEIGHTS : COMPLETED_WEIGHTS,
    { countMissingAsZero: true }
  );

module.exports = {
  DEFAULT_WEIGHTS,
  REGULAR_WEIGHTS,
  COMPLETED_WEIGHTS,
  PLACEMENT_POINTS,
  RATING_KEYS,
  evaluationAverage,
  normaliseWeights,
  bandOf,
  computeScore,
  overallScore,
};
