// Student performance score (0-100). Pure functions, no database access, so they are easy to test.
//
// Regular students (still in a class):
//   Attendance  40%  attendance % across their classes. None yet counts as 0.
//   Quiz        35%  average of the quiz marks the teacher entered, as a %. With no marked quiz
//                    yet this part is left out, so attendance and the teacher's star make the score.
//   Evaluation  25%  the teacher's star (1-5) as a % of 5. Not rated yet counts as 0.
//
// Completed students (no class still running): attendance 30%, quiz 25%, evaluation 25%, job 20%.
//   Placement   placed = 100, interview = 50, otherwise 0
//
// A student with no attendance, no rating and no finished course has no score yet.

// DEFAULT_WEIGHTS is only the admin "Score weights" setting (kept as it was); the score uses the two below.
const DEFAULT_WEIGHTS = { attendance: 40, classes: 20, evaluation: 40, placement: 0 };
const REGULAR_WEIGHTS = { attendance: 40, quiz: 35, evaluation: 25, placement: 0 };
const COMPLETED_WEIGHTS = { attendance: 30, quiz: 25, evaluation: 25, placement: 20 };
// Parts left out of the score (not counted as 0) when there is nothing to measure yet.
const SKIP_WHEN_MISSING = ['quiz'];
const PLACEMENT_POINTS = { placed: 100, interview: 50, looking: 0, not_yet: 0 };
const RATING_KEYS = ['skills', 'participation', 'assignments', 'behaviour'];

const round1 = (n) => Math.round(n * 10) / 10;

// The teacher's star for one evaluation. New evaluations hold one star (`overall`); older ones hold
// four ratings, and their average is used as the star.
const evaluationAverage = (ratings = {}) => {
  const overall = Number(ratings.overall);
  if (ratings.overall != null && Number.isFinite(overall)) return overall;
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
 * @param {number|null} input.evaluationAvg   teacher's star 1-5, or null when never evaluated
 * @param {number|null} input.quizPercent     average quiz marks 0-100, or null when no quiz is marked
 * @param {string} input.placementStatus
 * @param {object} weights  e.g. REGULAR_WEIGHTS
 */
const computeScore = (
  { attendance, enrollments = [], evaluationAvg = null, quizPercent = null, placementStatus = 'not_yet' },
  weights,
  options = {}
) => {
  const w = {};
  Object.keys(weights || {}).forEach((k) => {
    const n = Number(weights[k]);
    w[k] = Number.isFinite(n) && n >= 0 ? n : 0;
  });

  const attendancePercent = attendance && attendance.total > 0 ? (attendance.present / attendance.total) * 100 : null;
  const completed = enrollments.filter((e) => e.status === 'completed').length;

  const evaluationScore = evaluationAvg == null ? null : (evaluationAvg / 5) * 100;
  const quizScore = quizPercent == null || !Number.isFinite(Number(quizPercent)) ? null : Math.min(100, Math.max(0, Number(quizPercent)));
  const placementScore = PLACEMENT_POINTS[placementStatus] ?? 0;

  const parts = {
    attendance: attendancePercent,
    quiz: quizScore,
    evaluation: evaluationScore,
    placement: placementScore,
  };

  // No classes held, never rated, no quiz marks and nothing finished: don't invent a number.
  const hasEvidence = attendancePercent != null || evaluationAvg != null || quizScore != null || completed > 0;
  if (!hasEvidence) {
    return {
      score: null,
      band: 'new',
      components: Object.fromEntries(Object.keys(parts).map((k) => [k, { score: null, weight: w[k] }])),
    };
  }

  // Keep every weight in the total. A missing rating is 0, not "ignore it and use attendance only".
  // Quiz is the exception: with no marked quiz there is nothing to count, so it is left out.
  if (options.countMissingAsZero) {
    Object.keys(parts).forEach((k) => {
      if (parts[k] == null && !SKIP_WHEN_MISSING.includes(k)) parts[k] = 0;
    });
  }

  let weighted = 0;
  let weightSum = 0;
  Object.keys(parts).forEach((k) => {
    if (parts[k] == null || !(w[k] > 0)) return;
    weighted += parts[k] * w[k];
    weightSum += w[k];
  });
  const score = weightSum > 0 ? round1(weighted / weightSum) : null;

  return {
    score,
    band: bandOf(score, true),
    components: Object.fromEntries(
      Object.keys(parts).map((k) => [k, { score: parts[k] == null ? null : round1(parts[k]), weight: w[k] ?? 0 }])
    ),
  };
};

// Overall score for one student. `studying` means they still have a class running, so job is left out.
const overallScore = ({ attendance, enrollments = [], evaluationAvg = null, quizPercent = null, placementStatus = 'not_yet', studying = true }) =>
  computeScore(
    { attendance, enrollments, evaluationAvg, quizPercent, placementStatus: studying ? 'not_yet' : placementStatus },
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
