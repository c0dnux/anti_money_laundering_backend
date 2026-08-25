const neo4j = require("neo4j-driver");

let driver = null;

const getDriver = () => {
  if (driver) return driver;

  const uri = process.env.COGNODB_URI;
  const user = process.env.COGNODB_USER;
  const password = process.env.COGNODB_PASSWORD;

  if (!uri || !user || !password) {
    throw new Error(
      "Missing CognoDB configuration. Check COGNODB_URI, COGNODB_USER and COGNODB_PASSWORD in config.env.",
    );
  }

  driver = neo4j.driver(uri, neo4j.auth.basic(user, password), {
    maxConnectionPoolSize: 50,
    connectionAcquisitionTimeoutMs: 10000,
    connectionTimeout: 10000,
    disableLosslessIntegers: true,
  });

  return driver;
};

const closeDriver = async () => {
  if (driver) {
    await driver.close();
    driver = null;
  }
};

module.exports = { getDriver, closeDriver };
