/** Additional readonly account and Pi source checks for status --verbose.
 * No repair options, credentials, SDK loading or owner startup. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defaultStateHome } from "../workspace.ts";
import type { AssociatedStopFailure, OwnerDiagnosis } from "./autostart.ts";
import { ServiceCoordination } from "./coordination.ts";
import { GatewayStore } from "./gateway-store.ts";
import { captureEnvironment } from "./model-config.ts";
import {
  ambiguousWorkspace,
  createOwnerControl,
  diagnosisFromOutcome,
  resolveProjectControl,
} from "./owner-control.ts";
import {
  type DiagnosisOptions,
  describeBlock,
  describeDiagnosis,
  missingWorkspaceNote,
} from "./owner-recovery.ts";
import { ownerResponsive, serviceStatus } from "./owner-transport.ts";
import { type RecoveryEvent, RecoveryLog } from "./recovery-log.ts";
import { deliveryResourceRoots } from "./repository-coordination.ts";
import {
  defaultAgentDir,
  describePiProblem,
  preflightPi,
  readHostConfigAt,
  type StartupReport,
  startupReport,
} from "./runtime.ts";
import {
  type InspectOutcome,
  inspectProjectAt,
  inspectRegistry,
  inspectWorkbench,
  stoppedLedgerProjectRoots,
} from "./self-heal.ts";
import { serverConfigPath } from "./server-config.ts";

const CAUSES: Record<RecoveryEvent["cause"], string> = {
  reboot: "the machine restarted while Cadence was running",
  crash: "the Cadence process ended without its orderly stop",
  restart: "Cadence restarted itself after a runtime fault",
  storage: "some private files were incomplete or damaged",
};
const ACTIONS: Record<RecoveryEvent["actions"][number], string> = {
  "released-locks": "released its locks",
  "stopped-workers": "stopped leftover worker processes",
  "stopped-owner": "stopped the unresponsive owner",
  "continued-history": "continued its history after the last complete entry",
  "archived-history": "archived unreadable history and started a new one",
  "archived-state": "archived damaged state and started afresh",
  "rebuilt-registry": "rebuilt the project registry",
  "removed-temporaries": "set aside interrupted temporary files",
};
function scopeLabel(e: { scope: RecoveryEvent["scope"]; path: string | null }) {
  return e.scope === "project"
    ? `project ${e.path}`
    : e.scope === "workbench"
      ? "the workbench"
      : "the project registry";
}
function describeEvent(e: RecoveryEvent, archive?: string): string {
  const actions = e.actions.map((a) =>
    a === "stopped-workers" && e.workers
      ? `stopped ${e.workers} leftover worker process${e.workers === 1 ? "" : "es"}`
      : ACTIONS[a],
  );
  const kept =
    e.archive && archive
      ? ` Damaged files are kept for 30 days in ${archive}/${e.archive}.`
      : "";
  return `Cadence recovered ${scopeLabel(e)}: ${CAUSES[e.cause]}; ${actions.join(", ")}.${kept}`;
}
interface StatusSelection {
  stateHome?: string;
  serverConfig?: string;
  workspace?: string;
  agentDir?: string;
}
/** One selected agent directory (or an unreadable project selection) and the
 * owners that would load it. */
interface PiCheck {
  agentDir: string | null;
  cwd: string;
  targets: string[];
  report: StartupReport | null;
}
/** Exactly what an owner checks before it binds: the agent directory, then
 * auth.json, then models.json. SDK model loading (`pi-runtime`) is not run
 * here; management commands never import the SDK. */
function checkPi(agentDir: string, cwd: string): StartupReport | null {
  try {
    preflightPi(agentDir, cwd, captureEnvironment(process.env));
    return null;
  } catch (error) {
    return startupReport(error);
  }
}
function piSummary(check: PiCheck): string {
  const report = check.report;
  if (check.agentDir === null)
    return `  ${check.targets.join(", ")}: refused at ${report?.stage ?? "service"} (${report?.error ?? "corrupt-selected"})\n    Selected project configuration could not be verified; Pi model sources were not inferred from another project or default.`;
  const head = `  ${check.agentDir} (${check.targets.join(", ")}): `;
  if (!report) return `${head}OK`;
  const file = report.problem?.file;
  const path =
    file && file !== "agent-directory" ? join(check.agentDir, file) : null;
  return `${head}refused at ${report.stage} (${report.error})${
    report.problem ? `\n    ${describePiProblem(report.problem)}` : ""
  }${
    path
      ? `\n    File: ${path}. Cadence changed nothing; fix the file, then start the project again.`
      : ""
  }`;
}
type Line =
  | { target: string; outcome: InspectOutcome }
  | {
      target: string;
      outcome: {
        status: "blocked";
        reason: "associations-unreadable";
        pid: null;
      };
    }
  | {
      target: string;
      outcome: {
        status: "blocked";
        reason: AssociatedStopFailure["reason"] | "associations-unreadable";
        pid: number | null;
        host?: string;
        project?: string;
        failedProjects?: number;
      };
      stopFailure: OwnerDiagnosis;
    };
function summary(line: Line): string {
  if ("stopFailure" in line) {
    const detail = describeDiagnosis(line.stopFailure, "the workbench")
      .trimEnd()
      .replace(/\n/g, "\n    ");
    return `${line.target}: stopped, but associated project Stop was not confirmed\n    ${detail}`;
  }
  const o = line.outcome;
  switch (o.status) {
    case "clean":
      return `${line.target}: OK`;
    case "live":
      return `${line.target}: running`;
    case "reclaimable":
      return `${line.target}: left over (${CAUSES[o.cause]})${o.workers ? `, ${o.workers} leftover worker process${o.workers === 1 ? "" : "es"}` : ""}; recovers automatically at the next start`;
    default: {
      const detail =
        o.reason === "associations-unreadable"
          ? describeDiagnosis({ ...o, target: "workbench" }, line.target)
          : describeBlock(
              {
                reason: o.reason,
                pid: o.pid,
                ...(o.host ? { host: o.host } : {}),
                ...("primary" in o && o.primary.detail
                  ? { detail: o.primary.detail }
                  : {}),
              },
              line.target,
            );
      return `${line.target}: needs attention\n    ${detail.trimEnd().replace(/\n/g, "\n    ")}`;
    }
  }
}
export async function statusDetails(o: StatusSelection) {
  const stateHome = o.stateHome ?? defaultStateHome();
  const account = new ServiceCoordination(null, stateHome);
  const log = new RecoveryLog(account.files);
  const lines: Line[] = [];
  const registry = await inspectRegistry(account);
  lines.push({ target: "Project registry", outcome: registry });
  const roots = new Set<string>();
  try {
    for (const row of account.registryView()?.value.entries ?? [])
      roots.add(row.root);
  } catch {
    /* reported through the registry line */
  }
  for (const root of deliveryResourceRoots(account.files)) roots.add(root);
  for (const root of stoppedLedgerProjectRoots(account)) roots.add(root);
  if (o.workspace) {
    if (existsSync(o.workspace)) {
      try {
        roots.add(new ServiceCoordination(o.workspace, stateHome).store.root);
      } catch {
        // Invalid paths are reported by the caller. Keep any registered roots above.
      }
    } else {
      const resolved = resolveProjectControl(
        resolve(o.workspace),
        undefined,
        stateHome,
        { includeStopped: true },
      );
      if (resolved.kind === "resolved") roots.add(resolved.root);
    }
  }
  for (const root of roots) {
    const c = account;
    const missing = !existsSync(root);
    const outcome = await inspectProjectAt(c, root, {
      responsive: () => ownerResponsive(c.targetForRoot(root)),
    });
    lines.push({
      target: `Project ${root}${missing ? " (directory no longer exists)" : ""}`,
      outcome,
    });
  }
  const config = o.serverConfig ?? serverConfigPath(homedir());
  const store = new GatewayStore(config, stateHome);
  // A project without its own selection gets the workbench's agent directory
  // when the workbench prepares it, else the one `cadence project open` uses.
  let fallback = o.agentDir ?? defaultAgentDir(process.env);
  if (!o.agentDir)
    try {
      fallback = store.input()?.agentDir ?? fallback;
    } catch {
      /* reported through the workbench line */
    }
  const pi = new Map<string, PiCheck>();
  const configFailures: PiCheck[] = [];
  const selectPi = (agentDir: string, cwd: string, target: string) => {
    const check = pi.get(agentDir) ?? {
      agentDir,
      cwd,
      targets: [],
      report: null,
    };
    check.targets.push(target);
    pi.set(agentDir, check);
  };
  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      // Read the exact recorded root's host-config without re-inferring Git
      // ancestry, so a directory moved into a parent repository never reads
      // another project's agentDir.
      const saved = readHostConfigAt(account, root);
      selectPi(saved?.agentDir ?? fallback, root, `project ${root}`);
    } catch (error) {
      configFailures.push({
        agentDir: null,
        cwd: root,
        targets: [`project ${root}`],
        report: startupReport(error),
      });
    }
  }
  if (store.files.directory(store.directory)) {
    const outcome = await inspectWorkbench(store, {
      responsive: () => ownerResponsive(store),
    });
    if (outcome.status === "clean") {
      let stopFailure: OwnerDiagnosis | undefined;
      let associationsDamaged = false;
      try {
        const inspected = store.inspect();
        if (inspected.status === "stopped" && inspected.diagnosis)
          stopFailure = inspected.diagnosis;
        store.associatedProjects();
      } catch {
        associationsDamaged = true;
      }
      if (
        associationsDamaged ||
        (stopFailure?.status === "blocked" &&
          stopFailure.reason === "associations-unreadable")
      ) {
        lines.push({
          target: "Workbench",
          outcome: {
            status: "blocked",
            reason: "associations-unreadable",
            pid: null,
          },
        });
      } else if (stopFailure?.status === "blocked") {
        lines.push({
          target: "Workbench",
          outcome: {
            status: "blocked",
            reason: stopFailure.reason,
            pid: stopFailure.pid,
            ...(stopFailure.host ? { host: stopFailure.host } : {}),
            ...(stopFailure.project ? { project: stopFailure.project } : {}),
            ...(stopFailure.failedProjects
              ? { failedProjects: stopFailure.failedProjects }
              : {}),
          },
          stopFailure,
        });
      } else {
        lines.push({ target: "Workbench", outcome });
      }
    } else {
      lines.push({ target: "Workbench", outcome });
    }
    selectPi(fallback, homedir(), "the workbench");
  } else selectPi(fallback, homedir(), "new projects");
  for (const check of pi.values())
    if (check.agentDir !== null)
      check.report = checkPi(check.agentDir, check.cwd);
  const allPiChecks = [...pi.values(), ...configFailures];
  const recent = log.events(5);
  const usage = log.usage();
  process.stderr.write(
    `Cadence status\n${lines.map((l) => `  ${summary(l)}`).join("\n")}\nPi model sources (each project owner's checks before it starts; the SDK's model loading runs only when an owner starts, whose refusal names the field the same way):\n${allPiChecks.map(piSummary).join("\n")}\n${
      recent.length
        ? `Recent recoveries:\n${recent
            .map(
              (e) =>
                `  ${new Date(e.at).toLocaleString()}: ${describeEvent(e, log.archiveDirectory)}`,
            )
            .join("\n")}\n`
        : ""
    }${usage.entries ? `Archived damaged state: ${usage.entries} entr${usage.entries === 1 ? "y" : "ies"}, ${Math.ceil(usage.bytes / 1024)} KiB in ${log.archiveDirectory} (expires after 30 days).\n` : ""}`,
  );
  const needs =
    lines.some((l) => l.outcome.status === "blocked") ||
    allPiChecks.some((check) => check.report);
  return {
    status: needs ? "attention" : "ok",
    checks: lines.map((l) => ({
      target: l.target,
      status: l.outcome.status,
      ...(l.outcome.status === "blocked"
        ? {
            reason: l.outcome.reason,
            pid: l.outcome.pid,
            ...("host" in l.outcome && l.outcome.host
              ? { host: l.outcome.host }
              : {}),
            ...("project" in l.outcome && l.outcome.project
              ? { project: l.outcome.project }
              : {}),
            ...("failedProjects" in l.outcome && l.outcome.failedProjects
              ? { failedProjects: l.outcome.failedProjects }
              : {}),
          }
        : {}),
      ...(l.outcome.status === "reclaimable"
        ? { cause: l.outcome.cause, workers: l.outcome.workers }
        : {}),
    })),
    pi: allPiChecks.map((check) => ({
      agentDir: check.agentDir,
      targets: check.targets,
      ...(check.report ?? { status: "ok" }),
    })),
    archive: { ...usage, directory: log.archiveDirectory },
    recent: recent.map((e) => ({
      at: e.at,
      scope: e.scope,
      path: e.path,
      cause: e.cause,
      actions: e.actions,
      workers: e.workers,
      archive: e.archive,
    })),
  };
}

async function finalizeStatusReport<
  T extends { status: string; diagnosis?: OwnerDiagnosis },
>(report: T, verbose: boolean, selection: StatusSelection) {
  if (report.diagnosis?.status === "blocked") process.exitCode = 1;
  if (!verbose) return report;
  const details = await statusDetails(selection);
  if (details.status === "attention") process.exitCode = 1;
  return { ...report, details };
}

export async function statusReport(
  target: ServiceCoordination | GatewayStore,
  verbose: boolean,
  selection: StatusSelection,
  diagnosisOptions: DiagnosisOptions = {},
) {
  const observed = await serviceStatus(target).catch(() => ({
    status: "unavailable",
  }));
  const report = observed as {
    status: string;
    diagnosis?: OwnerDiagnosis;
  };
  if (report.diagnosis) {
    if (!verbose) {
      const prefix =
        target instanceof GatewayStore && report.status === "stopped"
          ? "Cadence workbench stopped; associated project Stop was not confirmed.\n"
          : "";
      process.stderr.write(
        prefix +
          describeDiagnosis(
            report.diagnosis,
            selection.workspace ?? "the workbench",
            diagnosisOptions,
          ),
      );
    }
  } else if (
    ["unavailable", "quarantined", "stopped"].includes(report.status)
  ) {
    const workspace = selection.workspace ?? null;
    const diagnosis = await createOwnerControl(
      target.stateHome,
    ).diagnoseOwner?.(workspace, selection.serverConfig);
    if (diagnosis) {
      report.diagnosis = diagnosis;
      if (
        report.status === "stopped" &&
        diagnosis.status === "blocked" &&
        diagnosis.reason === "state-conflict"
      )
        report.status = "unavailable";
      if (!verbose)
        process.stderr.write(
          describeDiagnosis(
            diagnosis,
            workspace ?? "the workbench",
            diagnosisOptions,
          ),
        );
    }
  }
  return finalizeStatusReport(report, verbose, selection);
}

/** Pure-readonly project status supporting both existing and moved/deleted
 * project directories. Never heals, writes disk, creates directories or starts owners. */
export async function projectStatusReport(
  workspace: string,
  verbose: boolean,
  selection: StatusSelection,
  diagnosisOptions: DiagnosisOptions = {},
) {
  const resolvedPath = resolve(workspace);
  if (existsSync(resolvedPath)) {
    const c = new ServiceCoordination(workspace, selection.stateHome);
    return statusReport(c, verbose, selection, diagnosisOptions);
  }
  const account = new ServiceCoordination(null, selection.stateHome);
  const registryLock = account.registryLockDiagnostic();
  let report: {
    status: string;
    workspace?: string;
    workspaceMissing: true;
    diagnosis?: OwnerDiagnosis;
    [key: string]: unknown;
  };
  let diagnosisTarget = resolvedPath;
  let useDiagnosisOptions = false;
  if (registryLock) {
    const reg = await inspectRegistry(account);
    const diagnosis: OwnerDiagnosis = diagnosisFromOutcome("registry", reg) ?? {
      target: "registry",
      status: "blocked",
      reason: "registry-locked",
      pid: null,
    };
    report = {
      status: "unavailable",
      ...registryLock,
      workspaceMissing: true,
      diagnosis,
    };
    diagnosisTarget = "the shared project registry";
  } else {
    const resolved = resolveProjectControl(
      resolvedPath,
      undefined,
      selection.stateHome,
      { includeStopped: true },
    );
    if (resolved.kind === "ambiguous") {
      report = {
        status: "unavailable",
        workspaceMissing: true,
        diagnosis: ambiguousWorkspace,
      };
    } else if (resolved.kind === "absent") {
      report = { status: "absent", workspaceMissing: true };
    } else {
      const observed = (await serviceStatus(resolved.target).catch(() => ({
        status: "unavailable",
      }))) as Record<string, unknown> & {
        status: string;
        diagnosis?: OwnerDiagnosis;
      };
      report = {
        ...observed,
        workspace: resolved.root,
        workspaceMissing: true,
      };
      if (
        !report.diagnosis &&
        (["unavailable", "quarantined"].includes(report.status) ||
          resolved.hasDeliveryResources)
      ) {
        const own = await inspectProjectAt(resolved.account, resolved.root, {
          responsive: () => ownerResponsive(resolved.target),
        });
        const diag = diagnosisFromOutcome("project", own);
        if (diag) {
          report.diagnosis = diag;
          if (
            diag.status === "blocked" &&
            (report.status === "stopped" || report.status === "absent")
          )
            report.status = "unavailable";
        }
      }
      diagnosisTarget = resolved.root;
      useDiagnosisOptions = true;
    }
  }
  process.stderr.write(missingWorkspaceNote(resolvedPath));
  if (!verbose && report.diagnosis)
    process.stderr.write(
      describeDiagnosis(
        report.diagnosis,
        diagnosisTarget,
        useDiagnosisOptions ? diagnosisOptions : undefined,
      ),
    );
  return finalizeStatusReport(report, verbose, selection);
}
