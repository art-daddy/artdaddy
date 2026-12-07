/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_ARTDADDY_RELEASE?: string;
  readonly VITE_ARTDADDY_ENV?: string;
  /** "true" when the Tauri CLI bundles the page for a debug shell (`tauri dev`, `tauri build --debug`); vite.config.ts
   *  passes it through (`envPrefix`). */
  readonly TAURI_ENV_DEBUG?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Injected by vite.config.ts from package.json — `artdaddy@<version>`. */
declare const __ARTDADDY_RELEASE__: string;
