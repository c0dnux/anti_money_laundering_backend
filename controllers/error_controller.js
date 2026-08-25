const AppError = require("../utils/app_error");
const neo4j = require("neo4j-driver");

/* ---------------------------------------------------------------------------
 * Central error handler for the AML API (JSON-only — the dashboard is a
 * vanilla-JS SPA that renders its own error states).
 *
 * Contract:
 *   - Operational AppErrors          -> their own status + message
 *   - CognoDB unreachable/expired    -> 503, clean message, no internals
 *   - Transient driver failures      -> 503 (safe to retry)
 *   - Anything else                  -> 500, generic message (details logged)
 *
 * Stack traces are only ever exposed in development.
 * ------------------------------------------------------------------------- */

const DB_UNAVAILABLE_MESSAGE =
  "Graph database is temporarily unavailable. Please try again shortly.";

const isTransientCode = (code) =>
  typeof code === "string" && code.startsWith("Neo.TransientError");

/** Driver v6 exposes a single Neo4jError class; severity rides on err.code. */
const isDbAvailabilityFailure = (err) => {
  const code = err.code ?? "";
  if (
    code === "ServiceUnavailable" ||
    code === "SessionExpired" ||
    code === "DatabaseUnavailable" ||
    isTransientCode(code)
  ) {
    return true;
  }
  return /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|connection (closed|reset)|WebSocket/i.test(
    err.message ?? "",
  );
};

/** Map raw driver/engine failures to safe operational errors. */
const normalizeDbError = (err) => {
  if (err instanceof neo4j.Neo4jError && isDbAvailabilityFailure(err)) {
    return new AppError(DB_UNAVAILABLE_MESSAGE, 503);
  }
  return null;
};

const sendErrorDev = (err, req, res) => {
  res.status(err.statusCode).json({
    status: err.status,
    message: err.message,
    stack: err.stack,
    requestId: req.id,
  });
};

const sendErrorProd = (err, req, res) => {
  if (err.isOperational) {
    return res.status(err.statusCode).json({
      status: err.status,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
      requestId: req.id,
    });
  }

  console.error("UNHANDLED ERROR:", err);
  res.status(500).json({
    status: "Error",
    message: "Something went wrong. Please try again.",
    requestId: req.id,
  });
};

module.exports = (err, req, res, next) => {
  err.statusCode = err.statusCode || 500;
  err.status = err.status || "Error";

  if (!(err instanceof AppError)) {
    err = normalizeDbError(err) ?? err;
  }

  if (process.env.NODE_ENV === "development") {
    sendErrorDev(err, req, res);
  } else {
    sendErrorProd(err, req, res);
  }
};
