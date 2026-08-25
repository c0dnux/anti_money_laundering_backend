require("dotenv").config({ path: require("path").join(__dirname, "..", "config.env") });
const { getDriver, closeDriver } = require("../db/driver");

const run = async () => {
  const driver = getDriver();
  try {
    await driver.verifyConnectivity();
    console.log("✅ Connectivity to CognoDB verified.");

    const { records } = await driver.executeQuery("RETURN 1 AS ping");
    console.log(`✅ First Cypher query OK — RETURN 1 → ${records[0].get("ping")}`);

    const serverInfo = await driver.getServerInfo();
    console.log(`✅ Server: agent=${serverInfo.agent}`);
  } catch (err) {
    console.error("❌ CognoDB connection failed:", err.message);
    console.error(
      "   Check that:\n" +
        "   - COGNODB_URI / COGNODB_USER / COGNODB_PASSWORD are correct in config.env\n" +
        "   - the instance is running (console.cognodb.com)\n" +
        "   - your network allows outbound Bolt (port 7687 over TLS).",
    );
    process.exitCode = 1;
  } finally {
    await closeDriver();
  }
};

run();
