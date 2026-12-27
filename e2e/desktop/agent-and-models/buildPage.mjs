// Build the app's page as a production build makes it, for the attachment lane's start-screen scenario (attachRefs.mjs):
// `vite build` (React's production build: no StrictMode double effects, which in the dev page send the start screen's
// first message before its footage is in) in the client's e2e mode (vite.config.ts refuses the sign-in bypass only in
// mode production). Run in a process of its own, so the lane's own Vite dev server keeps its development settings.
//
//   node e2e/desktop/agent-and-models/buildPage.mjs <outDir>      (VITE_API_BASE_URL and VITE_E2E_AUTH_BYPASS from the env)
//
// One test hook is added to the built page, the one the dev page reaches through `import('/src/store/auth.ts')`: the
// sign-in store is put on `globalThis.__artdaddyQaAuth`, so the lane can switch the AI on as a reachable server would
// leave it (the context-window lane's one step not done the way a person does it). Nothing else in the page changes.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const outDir = process.argv[2];
if (!outDir) throw new Error("usage: node buildPage.mjs <outDir>");

const exposeAuth = {
  name: "artdaddy-qa-expose-auth",
  enforce: "post",
  transform(code, id) {
    if (!id.replace(/\\/g, "/").endsWith("/src/store/auth.ts")) return null;
    return { code: `${code}\n;globalThis.__artdaddyQaAuth = useAuth;\n`, map: null };
  },
};

await build({
  root,
  configFile: path.join(root, "vite.config.ts"),
  mode: "e2e",
  logLevel: "warn",
  plugins: [exposeAuth],
  build: { outDir, emptyOutDir: true, sourcemap: false },
});
