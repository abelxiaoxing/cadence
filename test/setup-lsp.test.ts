import { expect, it, vi } from "vitest";
import { prepareLsp } from "../src/setup-lsp-entry.ts";

it("Pi setup is read-only by default, explicit once, and never installs over configured language tools", async () => {
  const configured: ReturnType<
    Parameters<typeof prepareLsp>[0]["listConfiguredPackages"]
  > = [];
  const packages = {
    listConfiguredPackages: () => configured,
    installAndPersist: vi.fn(async (source: string) => {
      configured.push({
        source,
        scope: "user",
        filtered: false,
        installedPath: "/fixture",
      });
    }),
  };
  expect(await prepareLsp(packages, false)).toContain("--install");
  expect(packages.installAndPersist).not.toHaveBeenCalled();
  expect(await prepareLsp(packages, true)).toContain(
    "Installed npm:pi-lsp-adapter@",
  );
  expect(await prepareLsp(packages, true)).toContain("nothing was installed");
  configured[0] = { source: "npm:pi-lens", scope: "user", filtered: false };
  await expect(prepareLsp(packages, true)).rejects.toThrow("missing");
  expect(packages.installAndPersist).toHaveBeenCalledTimes(1);
});
