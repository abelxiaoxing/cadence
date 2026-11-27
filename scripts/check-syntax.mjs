// Shell-free replacement for find | xargs; follows no directory symlinks.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const files = [];
function collect(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(file);
    else if (entry.isFile() && entry.name.endsWith(".mjs")) files.push(file);
  }
}
for (const directory of ["skills", "test", "scripts", "src", "web/src"]) {
  collect(path.join(root, directory));
}

function checkFile(file) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(process.execPath, ["--check", file], {
      stdio: ["ignore", "ignore", "pipe"],
      shell: false,
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    let settled = false;
    const finish = (ok, message = "") => {
      if (settled) return;
      settled = true;
      if (!ok)
        process.stderr.write(message || `${file}: syntax check failed\n`);
      resolve(ok);
    };
    child.on("error", (error) => finish(false, `${file}: ${error}\n`));
    child.on("close", (code) => finish(code === 0, stderr));
  });
}

let index = 0;
let ok = true;
const workers = Math.min(files.length, Math.max(1, availableParallelism()));
await Promise.all(
  Array.from({ length: workers }, async () => {
    while (index < files.length) {
      const file = files[index++];
      if (!(await checkFile(file))) ok = false;
    }
  }),
);
if (!ok) process.exit(1);
