// Module hooks for mcpLaneGuard.test.mjs, registered by mcpLaneFakeApp.mjs when a lane runs its webdriver path against
// the stand-in app: the two MCP lanes' own `./webdriver.mjs` becomes mcpLaneFakeDriver.mjs, which re-exports it and
// stands in only for starting the driver and the app. Every other importer keeps the real module.
const LANE = /\/e2e\/desktop\/(mcpAllTools|mcpBehaviour)\.desktop\.mjs$/;

export async function resolve(specifier, context, next) {
  if (specifier === "./webdriver.mjs" && LANE.test(context.parentURL ?? ""))
    return next("./mcpLaneFakeDriver.mjs", context);
  return next(specifier, context);
}
