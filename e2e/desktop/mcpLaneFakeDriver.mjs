// What an MCP lane imports as `./webdriver.mjs` when it runs its webdriver path against the stand-in app
// (mcpLaneFakeHooks.mjs): the real module, except that starting the driver, finding the build, checking the MCP port
// and starting the app are played by mcpLaneFakeApp.mjs. Nothing is started and no port is touched.
export * from "./webdriver.mjs";

const fake = globalThis.__mcpLaneFake;
if (!fake?.driver)
  throw new Error(
    "mcpLaneFakeDriver.mjs stands in for webdriver.mjs only under mcpLaneFakeApp.mjs with ARTDADDY_MCP_FAKE_DRIVER=1",
  );

export const appBinary = () => fake.driver.binary;
export const mcpPortTaken = async () => fake.driver.portTaken();
export const startDriver = async () => fake.driver.start();
export const newSession = async (application) => fake.driver.newSession(application);
