import { afterEach, describe, expect, it } from "vitest";
import { runtimeConfig, runtimeSetting } from "./runtime-config";

describe("runtime config", () => {
  afterEach(() => {
    delete window.__LAKESPACE_CONFIG__;
  });

  it("reads the deployment's settings and falls back when one is empty", () => {
    expect(runtimeConfig()).toEqual({});
    expect(runtimeSetting("studioMapcnEnabled", "true")).toBe("true");
    window.__LAKESPACE_CONFIG__ = { studioMapcnEnabled: "false" };
    expect(runtimeSetting("studioMapcnEnabled", "true")).toBe("false");
    window.__LAKESPACE_CONFIG__ = { studioMapcnEnabled: "" };
    expect(runtimeSetting("studioMapcnEnabled", "true")).toBe("true");
  });
});
