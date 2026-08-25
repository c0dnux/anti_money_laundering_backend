const dotenv = require("dotenv");
const path = require("path");

// Load env BEFORE requiring the app so every module sees the values at
// require-time.
dotenv.config({ path: path.join(__dirname, "config.env") });

const app = require("./app");
const { getDriver, closeDriver } = require("./db/driver");

process.on("uncaughtException", (err) => {
  console.log("UNCAUGHT EXCEPTION! 💥 Shutting down...");
  console.log(err.name, err.message);
  process.exit(1);
});

// Fail fast (with retries) instead of silently running without the graph.
// CognoDB speaks the Bolt protocol, so this is the standard neo4j driver's
// connectivity check against the live instance.
const connectWithRetry = async (retries = 3, delayMs = 5000) => {
  const driver = getDriver();
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await driver.verifyConnectivity();
      const { records } = await driver.executeQuery("RETURN 1 AS ping");
      void records;
      console.log("CognoDB connection successful!");
      return;
    } catch (err) {
      console.error(
        `❌ CognoDB connection error (attempt ${attempt}/${retries}):`,
        err.message,
      );
      if (attempt < retries) {
        console.log(`Retrying in ${delayMs / 1000} seconds...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  console.error(
    "❌ Could not connect to CognoDB. Check that:\n" +
      "   - COGNODB_URI / COGNODB_USER / COGNODB_PASSWORD are set in config.env, and\n" +
      "   - your instance is running and reachable from this network.",
  );
  process.exit(1);
};

const port = process.env.PORT || 3000;
let server;

const startServer = async () => {
  await connectWithRetry();
  server = app.listen(port, () => {
    console.log(`Server running on port ${port}...`);
  });
};

process.on("unhandledRejection", (err) => {
  console.log("UNHANDLED REJECTION! 💥 Shutting down...");
  console.log(err.name, err.message);
  if (server) {
    server.close(() => {
      process.exit(1);
    });
  } else {
    process.exit(1);
  }
});

const shutdown = async (signal) => {
  console.log(`👋 ${signal} RECEIVED. Shutting down gracefully`);
  // Force-exit if open connections prevent graceful close (prevents zombie
  // processes that hold the port).
  const forceTimer = setTimeout(() => process.exit(1), 10000);
  forceTimer.unref();

  try {
    if (server) await new Promise((resolve) => server.close(resolve));
    await closeDriver();
    console.log("💥 Process terminated!");
    process.exit(0);
  } catch (err) {
    console.error("Error during shutdown:", err.message);
    process.exit(1);
  }
};

process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("SIGINT", () => shutdown("SIGINT"));

startServer();
