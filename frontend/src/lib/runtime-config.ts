/**
 * Settings of this deployment, read when the page loads from `/config.js`.
 * The frontend image writes that file from its environment when the
 * container starts, so one image serves every environment without a build
 * per environment (docker/frontend/config.js.template). In development the
 * file in `public/` sets nothing and the build-time values apply.
 */
export interface RuntimeConfig {
  /** "false" turns the Studio map components off. */
  studioMapcnEnabled?: string;
}

declare global {
  interface Window {
    __LAKESPACE_CONFIG__?: RuntimeConfig;
  }
}

export function runtimeConfig(): RuntimeConfig {
  const value = typeof window === "undefined" ? undefined : window.__LAKESPACE_CONFIG__;
  return value && typeof value === "object" ? value : {};
}

/** A runtime setting, or `fallback` when the deployment leaves it empty. */
export function runtimeSetting(name: keyof RuntimeConfig, fallback: string | undefined): string | undefined {
  const value = runtimeConfig()[name];
  return typeof value === "string" && value !== "" ? value : fallback;
}
