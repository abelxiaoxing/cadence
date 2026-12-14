/** Explicit terminal setup only. No project activation, extension execution,
 * MCP connections, tool discovery or language-server downloads here. */
import { pathToFileURL } from "node:url";
import {
  DefaultPackageManager,
  getAgentDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const adapter = "npm:pi-lsp-adapter@0.2.1";
const languageTool =
  /^npm:(?:pi-lsp(?:-adapter|-manager)?|pi-lens|@mrclrchtr\/supi-lsp)(?:@|$)/u;

export async function prepareLsp(
  packages: Pick<
    DefaultPackageManager,
    "listConfiguredPackages" | "installAndPersist"
  >,
  install: boolean,
) {
  const configured = packages
    .listConfiguredPackages()
    .filter((p) => languageTool.test(p.source));
  if (configured.some((p) => p.installedPath))
    return "Pi already has a configured code intelligence package. Check its tools in Pi; nothing was installed.";
  if (configured.length)
    throw new Error(
      "Configured Pi language tools are missing. Repair them with pi update --extensions; no replacement installed.",
    );
  if (!install)
    return `No known Pi language package found. If your existing extension or MCP provides language tools, use it. Otherwise review ${adapter} and run cadence setup lsp --install to install it in this Pi user profile. Third-party code and npm scripts can run; configure server downloads in the extension. Text tools work without it.`;
  await packages.installAndPersist(adapter);
  if (
    !packages
      .listConfiguredPackages()
      .some((p) => p.source === adapter && p.installedPath)
  )
    throw new Error(
      "Pi did not confirm the installed package. Check pi list before taking further action.",
    );
  return `Installed ${adapter} through Pi. Configure the extension and check its language tools in a new Pi session.`;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const args = process.argv.slice(2);
    if (
      (args.length && process.env.CADENCE_SUBAGENT_CHILD === "1") ||
      (args.length && (args.length !== 1 || args[0] !== "--install"))
    )
      throw new Error(
        "Use cadence setup lsp [--install] from your own terminal.",
      );
    const cwd = process.cwd(),
      agentDir = getAgentDir();
    const settingsManager = SettingsManager.create(cwd, agentDir, {
      projectTrusted: false,
    });
    if (settingsManager.drainErrors().length)
      throw new Error(
        "Check your Pi settings before setting up language tools.",
      );
    const result = await prepareLsp(
      new DefaultPackageManager({ cwd, agentDir, settingsManager }),
      args.length === 1,
    );
    await settingsManager.flush();
    if (settingsManager.drainErrors().length)
      throw new Error(
        "Pi could not persist package settings. Inspect pi list.",
      );
    console.log(result);
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Pi package setup failed",
    );
    process.exitCode = 1;
  }
}
