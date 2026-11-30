#!/usr/bin/env node
// Checks that the hub's protocol constant records the version in
// `proto/protocol.json`. The daemon compiles its own constant from that file,
// so this parity check keeps both sides of a breaking change together.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const pkg = fileURLToPath(new URL("../", import.meta.url));

const record = z
  .object({ version: z.number() })
  .parse(JSON.parse(readFileSync(join(pkg, "proto", "protocol.json"), "utf8")));

const source = readFileSync(join(pkg, "src", "protocol-version.ts"), "utf8");

const match = /export const MACHINE_PROTOCOL_VERSION = (\d+);/u.exec(source);

if (match === null) {
  console.error(
    "src/protocol-version.ts does not declare MACHINE_PROTOCOL_VERSION.",
  );
  process.exit(1);
}

const hubVersion = Number(match[1]);

if (hubVersion !== record.version) {
  console.error(
    `The hub speaks protocol ${String(hubVersion)} but proto/protocol.json records ${String(record.version)}.`,
  );
  process.exit(1);
}
