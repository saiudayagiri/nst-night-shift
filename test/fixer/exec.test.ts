import { describe, expect, it } from "vitest";
import { childEnv } from "../../src/fixer/exec.ts";

describe("childEnv", () => {
  it("drops npm's script variables, INIT_CWD, NODE and the token, and keeps the rest", () => {
    const out = childEnv({
      PATH: "/usr/bin",
      HOME: "/home/x",
      NODE_OPTIONS: "--x",
      npm_config_local_prefix: "/repo",
      NPM_CONFIG_LOGLEVEL: "silent",
      npm_package_name: "n",
      npm_lifecycle_event: "fixer",
      npm_command: "run-script",
      npm_execpath: "/x",
      INIT_CWD: "/repo",
      NODE: "/bin/node",
      FIXER_GITHUB_TOKEN: "secret",
      EMPTY: undefined,
    });
    expect(out).toEqual({ PATH: "/usr/bin", HOME: "/home/x", NODE_OPTIONS: "--x" });
  });
});
