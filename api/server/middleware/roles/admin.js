const { SystemRoles } = require('librechat-data-provider');

function checkAdmin(req, res, next) {
  try {
    // Fail closed with the correct status when the request is unauthenticated,
    // instead of throwing on `req.user.role` and returning a misleading 500.
    if (!req.user) {
      return res.sendStatus(401);
    }
    if (req.user.role !== SystemRoles.ADMIN) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    next();
  } catch (error) {
    res.status(500).json({ message: 'Internal Server Error' });
  }
}

module.exports = checkAdmin;
