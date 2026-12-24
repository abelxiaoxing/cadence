/** Native model preference file: Pi's linked agent directory, explicit repair. */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  CadencePreferences,
  preferencesStore,
} from "../src/cadence-preferences.ts";

const model = {
  provider: "fixture",
  model: "fixed",
  api: "openai-completions",
  thinking: "off",
} as const;

it.skipIf(process.platform === "win32")(
  "follows a linked agent directory like Pi, but never a linked preference file",
  () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-preferences-link-"));
    const real = join(root, "dotfiles", "agent");
    mkdirSync(real, { recursive: true });
    symlinkSync(join(root, "dotfiles"), join(root, ".pi"));
    const linked = join(root, ".pi", "agent");
    new CadencePreferences(linked).save(model);
    expect(new CadencePreferences(linked).read()).toEqual(model);
    expect(
      JSON.parse(readFileSync(join(real, "cadence", "settings.json"), "utf8"))
        .model,
    ).toEqual(model);
    // A missing agent directory below a link resolves the same way.
    expect(new CadencePreferences(join(linked, "nested")).path).toBe(
      join(real, "nested", "cadence", "settings.json"),
    );
    const other = mkdtempSync(join(tmpdir(), "cadence-preferences-target-"));
    writeFileSync(join(other, "settings.json"), "{}");
    const unsafe = join(root, "unsafe");
    mkdirSync(join(unsafe, "cadence"), { recursive: true });
    symlinkSync(
      join(other, "settings.json"),
      join(unsafe, "cadence", "settings.json"),
    );
    expect(() => new CadencePreferences(unsafe).read()).toThrow();
    expect(() => new CadencePreferences(unsafe).choose(model)).toThrow();
    expect(readFileSync(join(other, "settings.json"), "utf8")).toBe("{}");
  },
);
it("an explicit choice atomically replaces a corrupt file; implicit saving never does", () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-preferences-repair-"));
  const p = new CadencePreferences(root);
  mkdirSync(join(root, "cadence"));
  writeFileSync(p.path, "{not json");
  expect(() => p.read()).toThrow();
  expect(() => p.save(model)).toThrow();
  expect(readFileSync(p.path, "utf8")).toBe("{not json");
  p.choose(model);
  expect(p.read()).toEqual(model);
  p.choose({ ...model, thinking: "high" });
  expect(p.read()).toEqual({ ...model, thinking: "high" });
});
it("saveAsync preserves corrupt-file refusal and atomically persists updates", async () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-preferences-async-"));
  const p = new CadencePreferences(root);
  await p.saveAsync(model);
  expect(p.read()).toEqual(model);
  // Unchanged save is a no-op; a changed choice atomically replaces.
  await p.saveAsync(model);
  await p.saveAsync({ ...model, thinking: "high" });
  expect(p.read()).toEqual({ ...model, thinking: "high" });
  writeFileSync(p.path, "{corrupt");
  await expect(p.saveAsync(model)).rejects.toThrow();
  expect(readFileSync(p.path, "utf8")).toBe("{corrupt");
});

it("preferencesStore maps named .env configs to sibling .settings.json and keeps v2 schema consistent", () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-preferences-v2-"));
  const defaultStore = preferencesStore(root);
  const namedEnv = join(root, "cadence", "servers", "work.env");
  const namedStore = preferencesStore(root, namedEnv);
  expect(defaultStore?.path).toBe(join(root, "cadence", "settings.json"));
  expect(namedStore?.path).toBe(
    join(root, "cadence", "servers", "work.settings.json"),
  );
  // Saving only defaultModel via savePreferences returns hasUnifiedRoles: true matching persisted v2 schema.
  const saved = namedStore!.savePreferences({ defaultModel: model });
  expect(saved.hasUnifiedRoles).toBe(true);
  expect(namedStore!.readSettings()).toEqual({
    model,
    favoriteModels: [],
    roles: {},
    hasUnifiedRoles: true,
  });
  // Default store stays untouched and isolated from the named server store.
  expect(defaultStore!.readSettings().model).toBeNull();
  // v1 settings.json + legacy .env roles merge cleanly on first v2 migration.
  const peer = { ...model, model: "peer" };
  defaultStore!.save(model); // writes v1
  expect(defaultStore!.readSettings().hasUnifiedRoles).toBe(false);
  const migrated = defaultStore!.savePreferences(
    { favoriteModels: ["fixture/fixed", "fixture/peer"] },
    { planning: peer },
  );
  expect(migrated).toEqual({
    model,
    favoriteModels: ["fixture/fixed", "fixture/peer"],
    roles: { planning: peer },
    hasUnifiedRoles: true,
  });
  expect(defaultStore!.readSettings()).toEqual(migrated);
  // Corrupt file refuses ordinary savePreferences, but explicit replaceCorrupt repairs atomically.
  writeFileSync(namedStore!.path, '{"schema":"cadence-settings/99"}');
  expect(() => namedStore!.readSettings()).toThrow("corrupt-selected");
  expect(() => namedStore!.savePreferences({ defaultModel: peer })).toThrow(
    "corrupt-selected",
  );
  const repaired = namedStore!.savePreferences(
    { defaultModel: peer },
    { research: model },
    { replaceCorrupt: true },
  );
  expect(repaired.model).toEqual(peer);
  expect(repaired.roles).toEqual({ research: model });
  expect(namedStore!.readSettings()).toEqual(repaired);
});
