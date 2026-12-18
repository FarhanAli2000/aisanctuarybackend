const jwt = require('jsonwebtoken');
const asyncHandler = require('express-async-handler');
const User = require('../models/User');
const TeacherProfile = require('../models/TeacherProfile');

// Verifies JWT and attaches the logged-in user to req.user
const protect = asyncHandler(async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    try {
      token = req.headers.authorization.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      req.user = await User.findById(decoded.id).select('name email role phone isActive');

      if (!req.user || !req.user.isActive) {
        res.status(401);
        throw new Error('Not authorized, account inactive or not found');
      }
      // A teacher made inactive on the Classes & Teachers page is locked out too
      if (req.user.role === 'teacher' && (await TeacherProfile.exists({ user: req.user._id, isActive: false }))) {
        res.status(401);
        throw new Error('Not authorized, account inactive or not found');
      }

      return next();
    } catch (error) {
      res.status(401);
      throw new Error('Not authorized, invalid token');
    }
  }

  if (!token) {
    res.status(401);
    throw new Error('Not authorized, no token provided');
  }
});

module.exports = { protect };
