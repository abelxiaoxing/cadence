/** Owner-only, repository-local checks for newly authored tests. No shell,
 * install, implicit package resolution or worker-selected commands. */
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { readBounded } from "../../workspace.ts";
import type { WorkflowPlan } from "../contracts/workflow.ts";
import {
  dependencyEntry,
  isTypeScriptConfig,
  type RequiredProbe,
} from "../workflow-acceptance.ts";
import { safeWorkflowFile } from "../workflow-git.ts";

type TestTools = NonNullable<WorkflowPlan["testTools"]>;
const biomeConfigs = ["biome.json", "biome.jsonc"];

/** Discovery is only for a new proposal. Neither admission nor revalidation
 * grants another tool when a dependency appears later. */
export function discoverTestTools(root: string, plan: WorkflowPlan): TestTools {
  const tools: TestTools = [];
  // A declaration alone does not provision dependencies. Respect explicit
  // links: [] and direct projects without installed tools.
  const setup = plan.setup.length > 0;
  if (
    !setup &&
    plan.delivery === "local-merge" &&
    !plan.links?.some((l) => l.path === "node_modules")
  )
    return tools;
  let pkg: {
    devDependencies?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
  };
  try {
    const data = readBounded(join(root, "package.json"), 1024 * 1024);
    if (!data) return tools;
    pkg = JSON.parse(data.toString("utf8"));
  } catch {
    return tools;
  }
  const declares = (name: string) =>
    typeof (pkg?.devDependencies?.[name] ?? pkg?.dependencies?.[name]) ===
      "string" &&
    (setup || existsSync(join(root, "node_modules", name, "package.json")));
  if (
    declares("@biomejs/biome") &&
    biomeConfigs.some((file) => existsSync(join(root, file)))
  )
    tools.push("biome");
  if (declares("typescript")) tools.push("typescript");
  return tools;
}

// Run the project's compiler in a tracked child, never in the service. Use
// the actual project options and imports, but report only errors in the new
// tests. Unrelated code and unbuilt outputs are checked by the final gates.
const typeScriptDiagnostics = `const ts=require('./node_modules/typescript/lib/typescript.js');
const {resolve}=require('node:path');
const [configs,...files]=process.argv.slice(1);
const host={getCurrentDirectory:process.cwd,getCanonicalFileName:f=>f,getNewLine:()=>'\\n'};
const report=errors=>{
  if(!errors.length)return;
  process.stderr.write(ts.formatDiagnostics(errors,host));
  process.exitCode=1;
};
for(const config of JSON.parse(configs)){
  const parsed=ts.getParsedCommandLineOfConfigFile(resolve(config),{noEmit:true},
    {...ts.sys,onUnRecoverableConfigFileDiagnostic:e=>report([e])});
  if(!parsed)continue;
  const included=new Set(parsed.fileNames.map(f=>resolve(f)));
  const targets=files.filter(f=>included.has(resolve(f)));
  if(!targets.length)continue;
  report(parsed.errors);
  const program=ts.createProgram({rootNames:parsed.fileNames,options:parsed.options,projectReferences:parsed.projectReferences});
  for(const target of targets){
    const source=program.getSourceFile(resolve(target));
    if(!source)throw Error('No TypeScript source for '+target);
    console.log(config+': '+target);
    report(program.getSyntacticDiagnostics(source));
    report(program.getSemanticDiagnostics(source));
  }
}`;

interface DraftCheck {
  name: string;
  args: string[];
  files: string[];
  format?: boolean;
}

export function draftChecks(
  root: string,
  tools: TestTools,
  files: string[],
  probes: RequiredProbe[],
  confirmed: readonly string[],
): DraftCheck[] {
  const checks: DraftCheck[] = [];
  if (!files.length) return checks;
  if (tools.includes("biome")) {
    const cli = "node_modules/@biomejs/biome/bin/biome";
    dependencyEntry(root, "node_modules", cli, confirmed);
    // No lint --write: only the formatter can alter bytes and only here.
    checks.push(
      {
        name: "Format new tests (Biome)",
        args: [cli, "format", "--write", "--no-errors-on-unmatched", ...files],
        files,
        format: true,
      },
      {
        name: "Check new tests (Biome)",
        args: [
          cli,
          "check",
          "--diagnostic-level=error",
          "--no-errors-on-unmatched",
          ...files,
        ],
        files,
      },
    );
  }
  const typed = files.filter((f) => /\.[cm]?tsx?$/u.test(f));
  if (tools.includes("typescript") && typed.length) {
    // A test may live outside its tsconfig's directory, e.g. test/web
    // included by web/tsconfig.json beside web/vitest.config.ts.
    const cases = probes.filter((p) => p.file && typed.includes(p.file));
    const configs = new Set(
      cases.flatMap((p) => p.inputs.filter(isTypeScriptConfig)),
    );
    for (const config of configs) safeWorkflowFile(root, config);
    const paths = [
      ...typed,
      ...cases.flatMap((p) => (p.config ? [p.config] : [])),
    ];
    for (const file of paths) {
      for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
        const config = posix.join(dir, "tsconfig.json");
        if (existsSync(safeWorkflowFile(root, config))) configs.add(config);
        if (dir === ".") break;
      }
    }
    if (configs.size) {
      dependencyEntry(
        root,
        "node_modules",
        "node_modules/typescript/lib/typescript.js",
        confirmed,
      );
      checks.push({
        name: "Check new tests (TypeScript)",
        args: [
          "--input-type=commonjs",
          "-e",
          typeScriptDiagnostics,
          "--",
          JSON.stringify([...configs]),
          ...typed,
        ],
        files: typed,
      });
    }
  }
  return checks;
}
