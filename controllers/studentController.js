const asyncHandler = require('express-async-handler');
const User = require('../models/User');
const StudentProfile = require('../models/StudentProfile');
const TeacherProfile = require('../models/TeacherProfile');
const Enrollment = require('../models/Enrollment');
const AuditLog = require('../models/AuditLog');
const triggerN8n = require('../utils/triggerN8n');
const { deleteStudentByProfile } = require('../utils/deleteStudent');
const { requireAndVerifyIdCards, cleanupIdCardFiles } = require('../utils/idCardFiles');

// @desc    Current student's profile (404 if enrollment form not submitted yet)
// @route   GET /api/students/me
// @access  Private/Student
const getMyStudentProfile = asyncHandler(async (req, res) => {
  if (req.user.role !== 'student') {
    res.status(403);
    throw new Error('Only students can access this endpoint');
  }

  const student = await StudentProfile.findOne({ user: req.user._id })
    .populate('user', 'name email phone isActive')
    .lean();

  if (!student) {
    res.status(404);
    throw new Error('Enrollment form not submitted yet');
  }

  res.json({ success: true, data: student });
});

// @desc    Register a new student (Admin only) - Workflow: WF-01
// @route   POST /api/students
// @access  Private/Admin
const registerStudent = asyncHandler(async (req, res) => {
  const {
    name,
    email,
    phone,
    password,
    address,
    identityDocType,
    guardianName,
    guardianContact,
    heardFrom,
  } = req.body;

  if (!name || !email || !phone || !password || !address) {
    cleanupIdCardFiles(req);
    res.status(400);
    throw new Error('Name, email, phone, password, and address are required');
  }

  if (heardFrom && !StudentProfile.HEARD_FROM.includes(heardFrom)) {
    cleanupIdCardFiles(req);
    res.status(400);
    throw new Error('Please choose how the student heard about us');
  }

  const hasIdUpload =
    req.files?.identityDocFront?.[0] || req.files?.identityDocBack?.[0];

  let idUrls;
  if (hasIdUpload) {
    if (!identityDocType) {
      cleanupIdCardFiles(req);
      res.status(400);
      throw new Error('Identity document type is required when uploading ID photos');
    }

    if (identityDocType === 'B-Form' && (!guardianName || !guardianContact)) {
      cleanupIdCardFiles(req);
      res.status(400);
      throw new Error('Guardian name and contact are required when identity document is B-Form');
    }

    try {
      idUrls = await requireAndVerifyIdCards(req, identityDocType);
    } catch (err) {
      res.status(err.statusCode || 400);
      throw err;
    }
  }

  const emailExists = await User.findOne({ email: email.toLowerCase() });
  if (emailExists) {
    res.status(400);
    throw new Error('A user with this email already exists');
  }

  // Create the base user account
  const user = await User.create({
    role: 'student',
    name,
    email,
    phone,
    password,
  });

  // Create the student-specific profile
  const profileFields = {
    user: user._id,
    address,
    enrollmentStatus: 'pending',
  };
  if (heardFrom) profileFields.heardFrom = heardFrom;

  if (idUrls) {
    profileFields.identityDocType = identityDocType;
    profileFields.identityDocFrontUrl = idUrls.identityDocFrontUrl;
    profileFields.identityDocBackUrl = idUrls.identityDocBackUrl;
    profileFields.identityDocImageUrl = idUrls.identityDocImageUrl;
    if (identityDocType === 'B-Form') {
      profileFields.guardianName = guardianName;
      profileFields.guardianContact = guardianContact;
    }
  }

  const studentProfile = await StudentProfile.create(profileFields);

  // Fire automation: WF-01 Registration -> sends registration confirmation email
  triggerN8n('student-registered', {
    studentId: studentProfile._id,
    userId: user._id,
    name: user.name,
    email: user.email,
  });

  res.status(201).json({
    success: true,
    data: {
      user: { _id: user._id, name: user.name, email: user.email, phone: user.phone },
      profile: studentProfile,
    },
  });
});

// @desc    Get all students (with populated user info)
// @route   GET /api/students
// @access  Private/Admin,Founder,Teacher
const getStudents = asyncHandler(async (req, res) => {
  const { status, search } = req.query;
  const match = {};
  if (status) match.enrollmentStatus = status;

  // A teacher only sees the students sitting in their own running classes.
  if (req.user.role === 'teacher') {
    const teacher = await TeacherProfile.findOne({ user: req.user._id }).select('_id').lean();
    const studentIds = teacher
      ? await Enrollment.distinct('student', { teacher: teacher._id, status: 'active' })
      : [];
    match._id = { $in: studentIds };
  }

  const pipeline = [
    { $match: match },
    { $sort: { createdAt: -1 } },
    {
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        as: 'user',
      },
    },
    { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
  ];

  if (search) {
    const term = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pipeline.push({
      $match: {
        $or: [
          { 'user.name': { $regex: term, $options: 'i' } },
          { 'user.email': { $regex: term, $options: 'i' } },
        ],
      },
    });
  }

  const hideIds = req.user.role !== 'admin';
  const project = {
    address: 1,
    identityDocType: 1,
    guardianName: 1,
    guardianContact: 1,
    enrollmentStatus: 1,
    isPaused: 1,
    pausedAt: 1,
    heardFrom: 1,
    createdAt: 1,
    updatedAt: 1,
    user: {
      _id: '$user._id',
      name: '$user.name',
      email: '$user.email',
      phone: '$user.phone',
      isActive: '$user.isActive',
    },
  };
  if (!hideIds) {
    project.identityDocImageUrl = 1;
    project.identityDocFrontUrl = 1;
    project.identityDocBackUrl = 1;
  }
  pipeline.push({ $project: project });

  const sanitized = await StudentProfile.aggregate(pipeline);

  res.json({ success: true, count: sanitized.length, data: sanitized });
});

// @desc    Get single student by id
// @route   GET /api/students/:id
// @access  Private/Admin,Founder,Teacher,Student(self)
const getStudentById = asyncHandler(async (req, res) => {
  const student = await StudentProfile.findById(req.params.id).populate(
    'user',
    'name email phone isActive'
  );

  if (!student) {
    res.status(404);
    throw new Error('Student not found');
  }

  // Students may only view their own profile
  if (req.user.role === 'student' && String(student.user._id) !== String(req.user._id)) {
    res.status(403);
    throw new Error('Not authorized to view this profile');
  }

  if (req.user.role === 'teacher') {
    const teacher = await TeacherProfile.findOne({ user: req.user._id }).select('_id').lean();
    const teaches =
      teacher && (await Enrollment.exists({ student: student._id, teacher: teacher._id, status: 'active' }));
    if (!teaches) {
      res.status(403);
      throw new Error('Not authorized to view this student');
    }
  }

  const obj = student.toObject();
  if (req.user.role !== 'admin' && req.user.role !== 'student') {
    delete obj.identityDocImageUrl;
    delete obj.identityDocFrontUrl;
    delete obj.identityDocBackUrl;
  }

  res.json({ success: true, data: obj });
});

// @desc    Update student profile
// @route   PUT /api/students/:id
// @access  Private/Admin
const updateStudent = asyncHandler(async (req, res) => {
  const student = await StudentProfile.findById(req.params.id);
  if (!student) {
    res.status(404);
    throw new Error('Student not found');
  }

  const {
    name,
    email,
    phone,
    password,
    address,
    identityDocType,
    guardianName,
    guardianContact,
    enrollmentStatus,
    heardFrom,
  } = req.body;

  if (heardFrom && !StudentProfile.HEARD_FROM.includes(heardFrom)) {
    res.status(400);
    throw new Error('Please choose how the student heard about us');
  }

  const user = await User.findById(student.user);
  if (!user) {
    res.status(404);
    throw new Error('Student user account not found');
  }

  if (email && email.toLowerCase() !== user.email) {
    const emailExists = await User.findOne({ email: email.toLowerCase() });
    if (emailExists) {
      res.status(400);
      throw new Error('A user with this email already exists');
    }
    user.email = email.toLowerCase();
  }
  if (name) user.name = name;
  if (phone) user.phone = phone;
  if (password) user.password = password;
  await user.save();

  const uploadingIds = Boolean(req.files && (req.files.identityDocFront || req.files.identityDocBack));

  if (address) student.address = address;
  // Doc type only changes together with new ID photos, so it never mismatches the stored images
  if (identityDocType && uploadingIds) student.identityDocType = identityDocType;
  if (guardianName !== undefined) student.guardianName = guardianName;
  if (guardianContact !== undefined) student.guardianContact = guardianContact;
  if (enrollmentStatus) student.enrollmentStatus = enrollmentStatus;
  if (heardFrom) student.heardFrom = heardFrom;

  const nextDocType = student.identityDocType;
  if (nextDocType === 'B-Form') {
    if (!student.guardianName || !student.guardianContact) {
      res.status(400);
      throw new Error('Guardian name and contact are required when identity document is B-Form');
    }
  }

  if (uploadingIds) {
    try {
      const idUrls = await requireAndVerifyIdCards(req, nextDocType);
      student.identityDocFrontUrl = idUrls.identityDocFrontUrl;
      student.identityDocBackUrl = idUrls.identityDocBackUrl;
      student.identityDocImageUrl = idUrls.identityDocImageUrl;
    } catch (err) {
      res.status(err.statusCode || 400);
      throw err;
    }
  }

  await student.save();
  const populated = await StudentProfile.findById(student._id).populate(
    'user',
    'name email phone isActive'
  );
  res.json({ success: true, data: populated });
});

// @desc    Pause or resume a student's courses (paused students are skipped in attendance)
// @route   PUT /api/students/:id/pause
// @access  Private/Admin
const setStudentPause = asyncHandler(async (req, res) => {
  const { paused } = req.body;
  if (typeof paused !== 'boolean') {
    res.status(400);
    throw new Error('paused must be true or false');
  }

  const student = await StudentProfile.findById(req.params.id);
  if (!student) {
    res.status(404);
    throw new Error('Student not found');
  }

  if (student.isPaused !== paused) {
    student.isPaused = paused;
    student.pausedAt = paused ? new Date() : undefined;
    await student.save();

    await AuditLog.create({
      user: req.user._id,
      action: paused ? 'student.paused' : 'student.resumed',
      entityType: 'StudentProfile',
      entityId: student._id,
    });
  }

  const populated = await StudentProfile.findById(student._id).populate(
    'user',
    'name email phone isActive'
  );
  res.json({ success: true, data: populated });
});

// @desc    Delete a student and related enrollments, fees, attendance
// @route   DELETE /api/students/:id
// @access  Private/Admin
const deactivateStudent = asyncHandler(async (req, res) => {
  const student = await StudentProfile.findById(req.params.id);
  if (!student) {
    res.status(404);
    throw new Error('Student not found');
  }

  await deleteStudentByProfile(student);

  res.json({ success: true, message: 'Student deleted' });
});

module.exports = {
  registerStudent,
  getMyStudentProfile,
  getStudents,
  getStudentById,
  updateStudent,
  setStudentPause,
  deactivateStudent,
};
