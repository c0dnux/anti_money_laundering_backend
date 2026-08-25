const express = require("express");
const app = express();
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config();

const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");

const AppError = require("./utils/app_error");
const errorController = require("./controllers/error_controller");
const accountRouter = require("./routes/account_routes");

// Use a fixed hop count (not `true`) so X-Forwarded-For cannot be spoofed to
// bypass rate limiting. Set TRUST_PROXY to the number of trusted proxies.
app.set(
  "trust proxy",
  Number(process.env.TRUST_PROXY) || (process.env.NODE_ENV === "production" ? 1 : 0),
);

// Assign a request ID to every request (log correlation + returned to clients).
app.use((req, res, next) => {
  req.id = req.get("X-Request-Id") || crypto.randomUUID();
  res.setHeader("X-Request-Id", req.id);
  next();
});

// CORS: the Vite dev server needs cross-origin access to the API in dev;
// in production the built SPA is served by this same origin.
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(",")
  : [
      "http://localhost:5173",
      "http://localhost:3000",
      "https://anti-money-laundering-frontend.vercel.app",
      "https://anti-money-launder-git-c3796a-saniabdulrahman851-1674s-projects.vercel.app",
      "https://anti-money-laundering-frontend-j01hk2wpv.vercel.app",
    ];
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new AppError("Not allowed by CORS", 403));
      }
    },
  }),
);

// Security headers. CDN sources kept for the frontend's Cytoscape.js bundle.
app.use(
  helmet({
    crossOriginOpenerPolicy: false,
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "https://cdn.jsdelivr.net", "https://unpkg.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://unpkg.com"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
      },
    },
  }),
);

// Logging with request-ID correlation (JSON in production, human-readable in dev).
morgan.token("req-id", (req) => req.id || "-");
if (process.env.NODE_ENV === "development") {
  app.use(morgan(":method :url :status :response-time ms [:req-id]"));
} else {
  app.use(
    morgan(
      '{"time":":date[iso]","requestId":":req-id","method":":method","url":":url","status":":status","durationMs":":response-time ms"}',
    ),
  );
}

// Rate limiting (in-memory store; single-instance free-tier deployment).
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res, next) =>
      next(new AppError("Too many requests. Please try again in 15 minutes.", 429)),
  }),
);

app.use(express.json());

// API routes
app.get("/api/v1/health", (req, res) => {
  res.status(200).json({ status: "success", message: "AML detector API is running" });
});
app.use("/api/v1/accounts", accountRouter);

// Built React dashboard (frontend/dist). SPA fallback keeps deep links working.
const staticDir = path.join(__dirname, "frontend", "dist");
app.use(express.static(staticDir));
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api")) return next();
  res.sendFile(path.join(staticDir, "index.html"), (err) => {
    if (err) next(new AppError("Dashboard build not found. Run the frontend build first.", 404));
  });
});

// Catch undefined API paths
app.all("/api/{*splat}", (req, res, next) => {
  next(new AppError(`Can't find ${req.originalUrl} on this server.`, 404));
});

app.use(errorController);

module.exports = app;
