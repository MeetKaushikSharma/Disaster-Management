/**
 * Global error handler middleware.
 * Must be the last middleware registered in app.js.
 */

const errorHandler = (err, req, res, next) => {
  console.error(`[Error] ${req.method} ${req.originalUrl}:`, err);

  // Mongoose validation error
  if (err.name === 'ValidationError') {
    const messages = Object.values(err.errors).map((e) => e.message);
    return res.status(400).json({ success: false, message: 'Validation failed', errors: messages });
  }

  // Mongoose duplicate key
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0];
    return res
      .status(409)
      .json({ success: false, message: `Duplicate value for field: ${field}` });
  }

  // Mongoose CastError (bad ObjectId)
  if (err.name === 'CastError') {
    return res.status(400).json({ success: false, message: `Invalid ID format: ${err.value}` });
  }

  // MongoDB 2dsphere / Geo coordinate key error
  if (err.message && (err.message.includes("Can't extract geo keys") || err.code === 16755)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid geographical coordinates: Longitude must be between -180 and 180, and Latitude between -90 and 90.',
    });
  }

  // Default
  const status = err.statusCode || 500;
  res.status(status).json({
    success: false,
    message: err.message || 'Internal Server Error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
  });
};

module.exports = errorHandler;
