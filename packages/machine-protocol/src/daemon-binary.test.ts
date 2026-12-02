import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { daemonBinary, hostTarget } from "./daemon-binary";

const repositoryRoot = resolve(__dirname, "../../..");

describe("daemonBinary", () => {
  it("finds the repository build of the daemon by default", () => {
    expect(daemonBinary({})).toBe(
      resolve(
        repositoryRoot,
        "apps/machine/dist",
        hostTarget(),
        "stead-machine",
      ),
    );
  });

  it("uses the configured binary directory", () => {
    expect(daemonBinary({ STEAD_MACHINE_BIN_DIR: "/opt/stead/bin" })).toBe(
      resolve("/opt/stead/bin", hostTarget(), "stead-machine"),
    );
  });
});
