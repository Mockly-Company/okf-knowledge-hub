import { isBuiltin } from "node:module";
import { defineConfig } from "vitest/config";

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
const supportsExperimentalSqliteFlag =
  nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5);
const needsExperimentalSqliteFlag =
  (!isBuiltin("node:sqlite") && supportsExperimentalSqliteFlag) ||
  process.execArgv.includes("--experimental-sqlite");

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,mjs}"],
    ...(needsExperimentalSqliteFlag
      ? {
          pool: "forks",
          execArgv: ["--experimental-sqlite"],
        }
      : {}),
  },
});
