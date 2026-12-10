const express = require('express');
const router = express.Router();
const { listQuizzes, setMode, createQuiz, saveMarks, deleteQuiz } = require('../controllers/quizController');
const { protect } = require('../middleware/authMiddleware');
const { allowRoles } = require('../middleware/roleMiddleware');
const upload = require('../middleware/uploadMiddleware');

router.use(protect);

router.get('/', allowRoles('teacher', 'student', 'admin', 'founder'), listQuizzes);
router.put('/mode', allowRoles('teacher'), setMode);
router.post('/', allowRoles('teacher'), upload.quizImage, createQuiz);
router.put('/:id/marks', allowRoles('teacher'), saveMarks);
router.delete('/:id', allowRoles('teacher'), deleteQuiz);

module.exports = router;
