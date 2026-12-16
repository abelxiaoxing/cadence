/** One approved argv, one fresh report. The pinned project adapter, not the
 * model, speaks this protocol. The nonce prevents accidental reuse, not a
 * malicious program running as the same OS user. */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { closed, integer, parseWireJson } from "../contracts/core.ts";
import { PrivateFiles } from "../private-files.ts";
import { AcceptanceInputError, testArguments } from "../workflow-acceptance.ts";

const REPORT_BYTES = 256 * 1024;
export function validateWitness(
  input: unknown,
  nonce: string,
  expected: readonly string[],
  red: boolean,
) {
  const data = closed(input, ["schema", "nonce", "files"]);
  const remaining = new Set(expected);
  if (
    data.schema !== "cadence-test-witness/1" ||
    data.nonce !== nonce ||
    !Array.isArray(data.files) ||
    !remaining.size ||
    remaining.size !== expected.length ||
    data.files.length !== expected.length
  )
    throw new AcceptanceInputError(
      "Invalid batch report identity or file count",
    );
  return data.files.map((value) => {
    const row = closed(value, [
      "file",
      "status",
      "executed",
      "passed",
      "failed",
      "durationMs",
      ...(Object.hasOwn(value ?? {}, "failureKind") ? ["failureKind"] : []),
    ]);
    if (typeof row.file !== "string" || !remaining.delete(row.file))
      throw new AcceptanceInputError("Duplicate or unrequested batch test");
    const executed = integer(row.executed, 0),
      passed = integer(row.passed, 0),
      failed = integer(row.failed, 0);
    const durationMs = integer(row.durationMs, 0);
    const missing =
      red && row.failureKind === "missing-local-module" && executed === 0;
    const valid = red
      ? row.status === "failed" &&
        (missing || (failed > 0 && row.failureKind === undefined))
      : row.status === "passed" &&
        passed > 0 &&
        failed === 0 &&
        row.failureKind === undefined;
    if (!valid || passed + failed !== executed)
      throw new AcceptanceInputError(
        `Expected ${red ? "failing" : "passing"} tests for ${row.file}`,
      );
    return {
      file: row.file,
      status: red ? ("failed" as const) : ("passed" as const),
      executed,
      passed,
      failed,
      durationMs,
      ...(missing ? { failureKind: "missing-local-module" as const } : {}),
    };
  });
}

export type BatchCommand = ReturnType<typeof prepareBatch>;
export function prepareBatch(
  template: readonly string[],
  tests: readonly string[],
  project: string,
  temp: string | undefined,
  obligations?: readonly string[],
) {
  if (!temp || !tests.length)
    throw new AcceptanceInputError(
      "Batch tests require a run-owned temporary directory and test files",
    );
  const files = tests.map(
    (file) => testArguments(["{file}"], file, project)[0],
  );
  const nonce = randomUUID();
  const directory = join(temp, `witness-${nonce}`);
  mkdirSync(directory, { mode: 0o700 });
  const original = lstatSync(directory);
  const storage = new PrivateFiles(directory);
  const path = join(directory, `${nonce}.json`);
  const argv = template.flatMap((arg) =>
    arg === "{files}" ? files : [arg === "{report}" ? path : arg],
  );
  return {
    argv,
    files,
    obligations,
    read(red: boolean) {
      const current = lstatSync(directory);
      if (original.dev !== current.dev || original.ino !== current.ino)
        throw new AcceptanceInputError("Batch report directory changed");
      const snapshot = storage.read(path, REPORT_BYTES);
      if (!snapshot) throw new AcceptanceInputError("Missing batch report");
      return validateWitness(
        parseWireJson(
          new TextDecoder("utf-8", { fatal: true }).decode(snapshot.bytes),
          REPORT_BYTES,
        ),
        nonce,
        files,
        red,
      );
    },
  };
}
