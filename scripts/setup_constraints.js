require("dotenv").config({ path: require("path").join(__dirname, "..", "config.env") });
const { getDriver, closeDriver } = require("../db/driver");

const STATEMENTS = [
  "CREATE CONSTRAINT account_id IF NOT EXISTS FOR (a:Account) REQUIRE a.id IS UNIQUE",
  "CREATE CONSTRAINT device_id IF NOT EXISTS FOR (d:Device) REQUIRE d.deviceId IS UNIQUE",
  "CREATE CONSTRAINT phone_number IF NOT EXISTS FOR (p:PhoneNumber) REQUIRE p.number IS UNIQUE",
  "CREATE CONSTRAINT ip_address IF NOT EXISTS FOR (i:IPAddress) REQUIRE i.ip IS UNIQUE",
  "CREATE CONSTRAINT address_id IF NOT EXISTS FOR (ad:Address) REQUIRE ad.id IS UNIQUE",
  "CREATE CONSTRAINT ssn_hash IF NOT EXISTS FOR (s:SSNID) REQUIRE s.hash IS UNIQUE",
  "CREATE INDEX transfer_timestamp IF NOT EXISTS FOR ()-[r:TRANSFERRED_TO]-() ON (r.timestamp)",
];

const run = async () => {
  const driver = getDriver();
  try {
    await driver.verifyConnectivity();
    for (const statement of STATEMENTS) {
      await driver.executeQuery(statement);
      console.log(`✅ ${statement}`);
    }
    console.log(`Done — ${STATEMENTS.length} schema statements applied.`);
  } catch (err) {
    console.error("❌ Constraint setup failed:", err.message);
    process.exitCode = 1;
  } finally {
    await closeDriver();
  }
};

run();
