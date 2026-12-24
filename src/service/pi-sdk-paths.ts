/** SDK-free managed Pi release path locator. Never imports any SDK module. */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

const SCOPE = ["@", "earendil-works"].join("");
const VERSION_NAME = /^[0-9A-Za-z._+-]{1,64}$/;
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

export interface ManagedPiRelease {
  version: string;
  installRoot: string;
  releaseDir: string;
  codingAgentDir: string;
  piAiDir: string;
  codingAgentEntry: string;
  piAiEntry: string;
  modelsSchemaPath: string | null;
}

function ownedRegularFile(path: string, maxBytes: number): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return false;
    if (
      process.platform !== "win32" &&
      process.getuid &&
      st.uid !== process.getuid()
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

function ownedDirectory(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (
      process.platform !== "win32" &&
      process.getuid &&
      st.uid !== process.getuid()
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

function resolveInside(rootDir: string, rel: string): string | null {
  if (!rel || rel.includes("\0")) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return null;
  }
  const candidate = resolve(rootReal, rel);
  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidate);
  } catch {
    return null;
  }
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  if (candidateReal !== rootReal && !candidateReal.startsWith(prefix))
    return null;
  return candidateReal;
}

function resolvePackageEntry(pkgDir: string): string | null {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!ownedRegularFile(pkgJsonPath, MAX_PACKAGE_JSON_BYTES)) return null;
  try {
    const raw = readFileSync(pkgJsonPath, "utf8");
    const pkg = JSON.parse(raw) as {
      exports?: unknown;
      main?: unknown;
    };
    let rel: string | undefined;
    if (pkg.exports && typeof pkg.exports === "object") {
      const dot = (pkg.exports as Record<string, unknown>)["."];
      if (typeof dot === "string") rel = dot;
      else if (dot && typeof dot === "object") {
        const record = dot as Record<string, unknown>;
        if (typeof record.import === "string") rel = record.import;
        else if (typeof record.default === "string") rel = record.default;
      }
    }
    if (!rel && typeof pkg.main === "string") rel = pkg.main;
    if (!rel) return null;
    const entry = resolveInside(pkgDir, rel);
    if (!entry || !ownedRegularFile(entry, 32 * 1024 * 1024)) return null;
    return entry;
  } catch {
    return null;
  }
}

/** Resolve Pi's own managed release under `<agentDir>/install/current-version`
 * (or explicit `PI_MANAGED_INSTALL_ROOT` when `agentDir` is omitted),
 * returning null when no valid release exists. */
export function resolveManagedPiRelease(
  agentDir: string | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): ManagedPiRelease | null {
  const explicit = env?.PI_MANAGED_INSTALL_ROOT;
  const candidateRoot =
    agentDir && isAbsolute(agentDir)
      ? join(agentDir, "install")
      : explicit && isAbsolute(explicit)
        ? explicit
        : null;
  if (!candidateRoot) return null;
  let installRoot: string;
  try {
    installRoot = realpathSync(candidateRoot);
  } catch {
    return null;
  }
  if (!ownedDirectory(installRoot)) return null;
  const currentFile = join(installRoot, "current-version");
  if (!ownedRegularFile(currentFile, 256)) return null;
  let version: string;
  try {
    version = readFileSync(currentFile, "utf8").trim();
  } catch {
    return null;
  }
  if (
    !version ||
    version === "." ||
    version === ".." ||
    !VERSION_NAME.test(version)
  )
    return null;
  const releaseDir = join(installRoot, "releases", version);
  if (!ownedDirectory(releaseDir)) return null;
  const codingAgentDir = join(
    releaseDir,
    "node_modules",
    SCOPE,
    "pi-coding-agent",
  );
  const piAiDir = join(releaseDir, "node_modules", SCOPE, "pi-ai");
  if (!ownedDirectory(codingAgentDir) || !ownedDirectory(piAiDir)) return null;
  const codingAgentEntry = resolvePackageEntry(codingAgentDir);
  const piAiEntry = resolvePackageEntry(piAiDir);
  if (!codingAgentEntry || !piAiEntry) return null;
  const schemaCandidate = join(codingAgentDir, "schemas", "models.schema.json");
  const modelsSchemaPath = ownedRegularFile(schemaCandidate, 2 * 1024 * 1024)
    ? schemaCandidate
    : null;
  return {
    version,
    installRoot,
    releaseDir,
    codingAgentDir,
    piAiDir,
    codingAgentEntry,
    piAiEntry,
    modelsSchemaPath,
  };
}

/** Resolve one exported `./api/<apiName>` subpath from a managed pi-ai directory. */
export function resolveManagedPiAiApiEntry(
  piAiDir: string,
  apiName: string,
): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(apiName)) return null;
  const pkgJsonPath = join(piAiDir, "package.json");
  if (!ownedRegularFile(pkgJsonPath, MAX_PACKAGE_JSON_BYTES)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
      exports?: Record<string, unknown>;
    };
    const key = `./api/${apiName}`;
    const target = pkg.exports?.[key];
    let rel: string | undefined;
    if (typeof target === "string") rel = target;
    else if (target && typeof target === "object") {
      const r = target as Record<string, unknown>;
      if (typeof r.import === "string") rel = r.import;
      else if (typeof r.default === "string") rel = r.default;
    }
    if (!rel) rel = `./dist/api/${apiName}.js`;
    const entry = resolveInside(piAiDir, rel);
    if (!entry || !ownedRegularFile(entry, 32 * 1024 * 1024)) return null;
    return entry;
  } catch {
    return null;
  }
}
