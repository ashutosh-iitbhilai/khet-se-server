import type { ErrorRequestHandler, RequestHandler } from 'express';
import mongoose from 'mongoose';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { isProd } from '../config/env';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(ApiError.notFound(`Route ${req.method} ${req.originalUrl} not found`));
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  let error: ApiError;

  if (err instanceof ApiError) {
    error = err;
  } else if (err instanceof mongoose.Error.ValidationError) {
    const details = Object.values(err.errors).map((e) => ({ field: e.path, message: e.message }));
    error = ApiError.badRequest('Validation failed', details);
  } else if (err instanceof mongoose.Error.CastError) {
    error = ApiError.badRequest(`Invalid ${err.path}`);
  } else if (err?.code === 11000) {
    // Usually two requests racing past the "already exists" check (e.g. a double-tapped sign-up).
    const field = Object.keys(err.keyValue ?? err.keyPattern ?? {})[0] ?? 'field';
    if (field === 'email') error = new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists. Log in instead.', [{ field: 'email', message: 'Already registered' }]);
    else if (field === 'phone') error = new ApiError(409, 'PHONE_TAKEN', 'An account with this mobile number already exists. Log in instead.', [{ field: 'phone', message: 'Already registered' }]);
    else error = ApiError.conflict('This already exists. Refresh and try again.');
  } else if (err?.type === 'entity.parse.failed') {
    error = ApiError.badRequest('Malformed JSON body');
  } else {
    logger.error('Unhandled error', err);
    error = new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
  }

  res.status(error.statusCode).json({
    success: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
      ...(!isProd && error.statusCode === 500 && err?.stack ? { stack: err.stack } : {}),
    },
  });
};
