import { describe, expect, it } from "vitest";
import { firstInstallEnv, withoutPnpHook } from "./yarn.js";

describe("firstInstallEnv", () => {
  it("lets Yarn write a new app's lockfile in CI, whatever the caller's environment says", () => {
    expect(firstInstallEnv("yarn", { CI: "true", PATH: "/bin" })).toEqual({
      CI: "true",
      PATH: "/bin",
      YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
    });
    expect(firstInstallEnv("yarn", { YARN_ENABLE_IMMUTABLE_INSTALLS: "true" })).toEqual({
      YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
    });
  });

  it("hands every other manager the environment as it is", () => {
    const env = { CI: "true", PATH: "/bin" };
    for (const pm of ["pnpm", "npm", "bun"] as const) expect(firstInstallEnv(pm, env)).toBe(env);
    expect(env).toEqual({ CI: "true", PATH: "/bin" });
  });
});

describe("withoutPnpHook", () => {
  const strip = (options: string) => withoutPnpHook({ PATH: "/bin", NODE_OPTIONS: options });

  it("takes out what Yarn puts into NODE_OPTIONS, and the variable when nothing else is in it", () => {
    for (const hook of [
      "--require /tmp/xfs-1/dlx-2/.pnp.cjs",
      "--require /tmp/xfs-1/dlx-2/.pnp.js",
      "--require /tmp/xfs-1/dlx-2/.pnp.cjs --experimental-loader file:///tmp/xfs-1/dlx-2/.pnp.loader.mjs",
      // A path with a space in it, as Yarn quotes it.
      '--require "/tmp/my files/.pnp.cjs" --experimental-loader file:///tmp/my%20files/.pnp.loader.mjs',
      '--require "C:\\\\Users\\\\Ada Lovelace\\\\dlx-2\\\\.pnp.cjs"',
    ]) {
      expect(strip(hook), hook).toEqual({ PATH: "/bin" });
      expect(strip(`--max-old-space-size=4096 ${hook} --enable-source-maps`), hook).toEqual({
        PATH: "/bin",
        NODE_OPTIONS: "--max-old-space-size=4096 --enable-source-maps",
      });
    }
  });

  it("leaves every other environment as it is", () => {
    for (const env of [
      {},
      { NODE_OPTIONS: "--max-old-space-size=4096" },
      { NODE_OPTIONS: "--require ./instrument.cjs --import ./pnp.mjs" },
    ]) {
      expect(withoutPnpHook(env)).toBe(env);
    }
  });
});
