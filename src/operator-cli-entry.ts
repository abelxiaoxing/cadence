import path from "node:path";
import { inspectConsumer, inspectRuns } from "./operator-tools.ts";

try {
  const [command = "status", root = process.cwd(), ...extra] =
    process.argv.slice(2);
  if (!["status", "runs"].includes(command) || extra.length)
    throw new Error("usage");
  const result =
    command === "status"
      ? inspectConsumer(path.resolve(root))
      : inspectRuns(path.resolve(root));
  console.log(JSON.stringify(result, null, 2));
} catch {
  // Do not print arbitrary filesystem/configuration text or credentials.
  console.error(
    JSON.stringify({
      ok: false,
      error: "operator-refused",
      usage: "node <cadence>/src/operator-cli.mjs status|runs [workspace]",
    }),
  );
  process.exitCode = 1;
}
