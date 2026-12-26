// Every response goes through one helper, so none can miss a security header or
// `Cache-Control: no-store`. This fails when anything else in src/ writes a status
// line or headers itself.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
const HELPER = "respond.ts";
const WRITES_A_RESPONSE = /\b(writeHead|setHeader|socket\.end|socket\.write)\s*\(/;

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
  );

describe("responses", () => {
  it(`are written only by src/${HELPER}`, () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => file !== join(SRC, HELPER))
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .map((line, index) => ({ line, index }))
          .filter(({ line }) => WRITES_A_RESPONSE.test(line))
          .map(({ index }) => `${file.slice(SRC.length + 1)}:${index + 1}`),
      );

    expect(offenders).toEqual([]);
  });
});
