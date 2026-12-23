const jwt = require('jsonwebtoken')

// No fallback here on purpose — index.js validates JWT_SECRET at startup
// (refuses to boot in production without a real one).
const JWT_SECRET = process.env.JWT_SECRET

module.exports = function requireAuth(req, res, next) {
  const auth = req.headers.authorization
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token provided' })
  try {
    req.user = jwt.verify(auth.slice(7), JWT_SECRET)
    next()
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' })
  }
}
