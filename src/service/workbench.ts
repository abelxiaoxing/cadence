/** Composition of independent conversations, readonly files and explicit project opening. */
import { opendirSync } from "node:fs";
import { join } from "node:path";
import {
  type CadencePreferences,
  preferencesStore,
} from "../cadence-preferences.ts";
import { sanitizeText } from "../worker-redaction.ts";
import { activityReaderScope } from "./activity-files.ts";
import type { CheckoutGate } from "./checkout-gate.ts";
import { openProjectDirectory } from "./cli.ts";
import {
  ContractError,
  canonicalJson,
  closed,
  parseWireJson,
  text,
} from "./contracts/core.ts";
import {
  decodeWorkbenchCommand,
  decodeWorkbenchRead,
  type WorkbenchCommand,
  type WorkbenchPort,
  type WorkbenchRead,
  type WorkbenchResult,
} from "./contracts/workbench.ts";
import type { ConversationContexts } from "./conversation-contexts.ts";
import { ConversationImages } from "./conversation-images.ts";
import { ConversationText } from "./conversation-text.ts";
import { ConversationWorkflow } from "./conversation-workflow.ts";
import { Conversations } from "./conversations.ts";
import type { ServiceCoordination } from "./coordination.ts";
import type { OwnerModelChoice } from "./model-choice.ts";
import type { OwnerModelContext } from "./model-context.ts";
import type { ServiceOwner } from "./owner.ts";
import type { Caller } from "./ports.ts";
import { hash } from "./private-files.ts";
import { WorkbenchFiles } from "./workbench-files.ts";
import { UnacceptedConversationCommand } from "./workbench-send-refusal.ts";
import { WorkbenchStreamHub } from "./workbench-stream.ts";
import {
  cadenceSettings,
  changeRole,
  coordinatorModel,
  savePreferences,
} from "./workflows/role-models.ts";
import { Workflows } from "./workflows.ts";
import { readWorkspaceGit } from "./workspace-git.ts";

export class Workbench implements WorkbenchPort {
  readonly images = new ConversationImages();
  private readonly texts = new ConversationText();
  readonly conversations: Conversations;
  readonly contexts: ConversationContexts;
  readonly files: WorkbenchFiles;
  readonly workflows: Workflows;
  readonly cadence: ConversationWorkflow;
  readonly stream: WorkbenchStreamHub;
  private readonly projectRoot: string;
  private readonly opening = new Map<
    string,
    { identity: string; result: Promise<WorkbenchResult> }
  >();
  constructor(
    private readonly o: {
      coordination: ServiceCoordination;
      owner: ServiceOwner;
      models: OwnerModelContext;
      choice: OwnerModelChoice;
      gate: CheckoutGate;
      cwd: string;
      agentDir: string;
      roleConfig?: string;
      projectsEnabled: boolean;
      hostUrl: URL;
      secrets(): readonly string[];
      checkEnvironment?: Readonly<NodeJS.ProcessEnv>;
      /** Where the project's Pi sessions live; defaults to Pi's own resolution. */
      sessionDir?: string;
      /** Optional hook invoked after a live conversation turn settles while idle. */
      onTurnSettled?: (cwd: string) => void;
    },
  ) {
    const { gate, ...common } = o;
    this.stream = new WorkbenchStreamHub(
      () => o.owner.lease.registration.epoch,
      () => this.conversations.records.sessions.directory,
    );
    this.conversations = new Conversations({
      ...common,
      stream: this.stream,
      resolveCoordinatorModel: () => coordinatorModel(this.workflows.store),
    });
    this.contexts = this.conversations.contexts;
    this.workflows = new Workflows({
      ...common,
      gate,
      contexts: this.contexts,
      onWorkflowChanged: (change) => {
        if (change?.transcriptOnly && change.runId && change.stepId) {
          this.stream.scheduleDirty(
            `wf:${change.runId}:${change.stepId}`,
            ["workflow-transcript"],
            {
              immediate: change.immediate,
              conversationId: change.conversationId,
              runId: change.runId,
              stepId: change.stepId,
            },
          );
          return;
        }
        this.stream.emitDirty(
          ["workflow-active", "cadence"],
          change?.conversationId,
          {
            ...(change?.runId ? { runId: change.runId } : {}),
            ...(change?.stepId ? { stepId: change.stepId } : {}),
          },
        );
      },
    });
    this.files = new WorkbenchFiles(
      o.coordination.store.root,
      [o.coordination.files.namespace, o.agentDir],
      o.secrets,
    );
    this.cadence = new ConversationWorkflow({
      ...o,
      contexts: this.contexts,
      conversations: this.conversations,
      workflows: this.workflows,
      cwd: this.files.root,
      files: this.files,
    });
    this.workflows.setOnAdmitted((event) =>
      this.cadence.linkAdmittedRun(event),
    );
    this.workflows.setOnSettled((event) =>
      this.cadence.releaseDeliveryLane(event.conversationId, event.runId),
    );
    this.workflows.setLaneGuard({
      assertAvailable: (conversationId, allowedRunId) =>
        this.cadence.assertDeliveryLaneAvailable(conversationId, allowedRunId),
      acquire: (conversationId, runId) =>
        this.cadence.acquireDeliveryLane(conversationId, runId),
      release: (conversationId, runId) =>
        this.cadence.releaseDeliveryLane(conversationId, runId),
    });
    // Repair any run link missed during an abrupt crash right after admission,
    // strictly scoped to runs settled from interrupted state on this startup.
    this.cadence.reconcileRecoveredRuns(this.workflows.recoveredRuns);
    this.cadence.reconcileRecoveredLaneDeliveries(
      this.workflows.store.getRecoveredLaneDeliveries(),
    );
    // Control records are not a startup gate: one unusable record degrades
    // only its own conversation (see ConversationWorkflow.read).
    this.conversations.assertSettled();
    this.projectRoot = join(
      o.coordination.files.namespace,
      "workbench-projects-v1",
    );
  }
  activityReaderScope() {
    return activityReaderScope(this.o.agentDir, this.o.sessionDir);
  }
  activity() {
    this.o.owner.lease.assert();
    return [...this.conversations.activity(), ...this.workflows.activity()];
  }
  closeReads(): void {
    this.stream.close();
    this.images.clear();
    this.texts.clear();
    this.workflows.closeHistory();
    this.conversations.records.closeReads();
  }
  detach(attachmentId: string): void {
    this.images.detach(attachmentId);
    this.texts.detach(attachmentId);
  }
  revokeGrants(): void {
    this.images.clear();
    this.texts.clear();
  }
  flushPreferences(): Promise<void> {
    return this.contexts.flushPreferences();
  }
  read(value: WorkbenchRead): WorkbenchResult | Promise<WorkbenchResult> {
    const request = decodeWorkbenchRead(value);
    this.o.owner.lease.assert();
    switch (request.kind) {
      case "project-knowledge":
        return this.cadence.knowledge(request.source).then((observation) => ({
          kind: "file" as const,
          path: "project-knowledge",
          text: JSON.stringify(observation),
          limited: false,
        }));
      case "conversation-context":
        return {
          kind: request.kind,
          context: this.contexts.records.read(request.location).context,
        };
      case "reload-conversation-models":
        // Refuse an obsolete conversation location before changing owner state.
        this.contexts.records.read(request.location);
        return this.o.models
          .reloadCatalog({ refreshNetwork: false })
          .then(() => ({
            kind: "conversation-models" as const,
            catalog: this.contexts.catalog(request.location),
          }));
      case "reload-models":
        return this.o.models
          .reloadCatalog({ refreshNetwork: false })
          .then(() => ({
            kind: "models" as const,
            catalog: this.o.choice.catalog(),
          }));
      case "conversation-models":
        return {
          kind: request.kind,
          catalog: this.contexts.catalog(request.location),
        };
      case "cadence-conversation":
        return {
          kind: request.kind,
          state: this.cadence.records.state(request.id, request.leaf),
        };
      case "workflow-role-settings": {
        const settings = cadenceSettings(this.workflows.store);
        return {
          kind: request.kind,
          epoch: this.o.owner.lease.registration.epoch,
          roles: settings.roles,
          defaultModel: settings.defaultModel,
          favoriteModels: settings.favoriteModels,
        };
      }
      case "workflow-active": {
        const active = this.workflows.activeRuns();
        // Admission identity is authoritative; copied/forked history is not.
        const links = active.runs.flatMap((run) => {
          const context = run.execution;
          const location = context?.version.conversation;
          return location &&
            context?.checkoutRoot === this.o.coordination.store.root &&
            context.version.epoch === run.epoch &&
            context.cwd === location.cwd
            ? [{ runId: run.id, conversationId: location.id }]
            : [];
        });
        return { ...active, links };
      }
      case "workflow-history":
        return this.workflows.history(request.after, request.scan);
      case "workflow-transcript":
        return this.workflows.transcript(
          request.id,
          request.stepId,
          request.page,
        );
      case "workflow-detail":
        return this.workflows.detail(
          request.id,
          request.stepId,
          request.page,
          request.pageSize,
        );
      case "workflow-agreement":
        return this.workflows.agreement(
          request.id,
          request.revision,
          request.page,
        );
      case "workflow-wave":
        return this.workflows.wave(request.id, request.milestoneId);
      case "workflow-revisions":
        return this.workflows.revisions(
          request.id,
          request.page,
          request.pageSize,
        );
      case "workflow-amendment":
        return this.workflows.amendment(request.id);
      case "workflow":
        return this.workflows.view(request.id, request.before);
      case "conversation-active":
      case "conversations": {
        const value =
          request.kind === "conversation-active"
            ? this.conversations.records.activeConversations()
            : this.conversations.records.list(
                request.after ?? null,
                request.archived === true,
              );
        if (
          value.kind !== "conversations" &&
          value.kind !== "conversation-active"
        )
          return value;
        return {
          ...value,
          entries: value.entries.map((entry) => ({
            ...entry,
            cadence: this.cadence.records.observe(entry.id).enabled,
          })),
        };
      }
      case "conversation":
        return this.conversations.records.conversation(
          request.id,
          request.leaf,
          request.known,
        );
      case "conversation-turn":
        return this.conversations.records.turnSteps(
          request.id,
          request.leaf,
          request.ordinal,
          request.before,
        );
      case "conversation-text":
        return this.conversations.records.textPart(request);
      case "conversation-image":
        return this.conversations.records.image(request);
      case "conversation-step":
        return this.conversations.records.step(
          request.id,
          request.leaf,
          request.turnId,
          request.step,
          request.part,
        );
      case "conversation-tree":
        return this.conversations.records.tree(request.id, request.leaf);
      case "files":
      case "file":
      case "file-part":
      case "workspace-git": {
        const cwd = this.contexts.directory(request.location);
        const privateRoots = [
          this.o.coordination.files.namespace,
          this.o.agentDir,
        ];
        if (request.kind === "workspace-git")
          return readWorkspaceGit(
            cwd,
            request.detail,
            this.o.secrets(),
            privateRoots,
          );
        const files = new WorkbenchFiles(cwd, privateRoots, this.o.secrets);
        return request.kind === "files"
          ? files.list(request.path)
          : request.kind === "file"
            ? files.read(request.path)
            : files.part(request.path, request.offset);
      }
      case "directories":
        return this.files.list(request.path, true);
      case "projects":
        return this.projects();
    }
  }
  private send(
    request: Extract<
      WorkbenchCommand,
      { kind: "send" | "cadence-send" | "cadence-exit" }
    >,
    caller?: Caller,
  ): WorkbenchResult {
    const wire = request;
    const claimImages = () =>
      wire.kind === "cadence-exit" ? [] : this.images.claim(wire, caller);
    let mayHaveEffects = true;
    try {
      const state = this.cadence.records.state(request.conversationId);
      mayHaveEffects =
        this.o.owner.state !== "idle" ||
        state.head === request.commandId ||
        this.conversations.attempted(request.conversationId, request.commandId);
      const accepting = () => {
        mayHaveEffects = true;
      };
      if (request.kind !== "cadence-exit" && request.textRef) {
        if (mayHaveEffects) {
          const receipt = this.conversations.uploadReceipt(request);
          if (receipt) return receipt;
        }
        request = this.texts.claim(request, caller);
      }
      if (request.kind === "send") {
        if (request.exitRevision !== undefined)
          return this.cadence.exitAndSend(request, accepting, claimImages);
        // A lost reply observes its original acceptance before mode checks.
        const receipt = this.conversations.receipt(request);
        if (receipt) return receipt;
        if (state.notice) throw new ContractError("corrupt-selected");
        if (state.enabled) throw new ContractError("conflict");
        return this.conversations.send(
          request,
          undefined,
          accepting,
          claimImages,
        );
      }
      if (request.kind === "cadence-exit")
        return this.cadence.send(
          {
            ...request,
            kind: "cadence-send",
            text: "exit cadence",
            model: request.location
              ? this.contexts.snapshot(request.location).version
              : this.o.choice.snapshot().version,
            intent: "exit",
          },
          accepting,
        );
      return this.cadence.send(request, accepting, claimImages);
    } catch (error) {
      if (!mayHaveEffects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  /** A message for the reply in progress. It binds that run, so in Cadence
   * mode the run is the coordinator turn the mode names. */
  private input(
    request: Extract<WorkbenchCommand, { kind: "conversation-input" }>,
    caller?: Caller,
  ): WorkbenchResult {
    let mayHaveEffects = true;
    try {
      const state = this.cadence.records.state(request.conversationId);
      mayHaveEffects =
        this.o.owner.state !== "idle" ||
        this.conversations.attempted(request.conversationId, request.commandId);
      if (request.textRef) {
        if (mayHaveEffects) {
          const receipt = this.conversations.uploadReceipt(request);
          if (receipt) return receipt;
        }
        request = this.texts.claim(request, caller);
      }
      // A lost reply observes its original acceptance before mode checks.
      const receipt = this.conversations.receipt(request);
      if (receipt) return receipt;
      if (state.notice) throw new ContractError("corrupt-selected");
      if (state.enabled && state.head !== request.turnId)
        throw new ContractError("stale");
      return this.conversations.input(request, state.enabled, () => {
        mayHaveEffects = true;
      });
    } catch (error) {
      if (!mayHaveEffects && error instanceof ContractError)
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    }
  }
  /** Withdraws a waiting message. A refusal changes nothing; only a failed
   * record write, which quarantines the owner, leaves the outcome uncertain. */
  private withdraw(
    request: Extract<WorkbenchCommand, { kind: "conversation-input-cancel" }>,
  ): WorkbenchResult | Promise<WorkbenchResult> {
    const unaccepted = (error: unknown): never => {
      if (error instanceof ContractError && this.o.owner.state === "idle")
        throw new UnacceptedConversationCommand(error.code);
      throw error;
    };
    try {
      const result = this.conversations.cancelInput(request);
      return result instanceof Promise ? result.catch(unaccepted) : result;
    } catch (error) {
      return unaccepted(error);
    }
  }
  private projects(): WorkbenchResult {
    const secrets = this.o.secrets();
    if (sanitizeText(this.o.cwd, secrets) !== this.o.cwd)
      throw new ContractError("forbidden");
    const entries = [{ path: this.o.cwd, current: true }],
      files = this.o.coordination.files;
    if (!files.directory(this.projectRoot))
      return { kind: "projects", entries };
    const directory = opendirSync(this.projectRoot);
    try {
      for (let e = directory.readSync(); e; e = directory.readSync()) {
        if (
          !e.isFile() ||
          !/^[a-f0-9]{64}\.json$/.test(e.name) ||
          entries.length > 128
        )
          throw new ContractError("corrupt-selected");
        const saved = files.read(join(this.projectRoot, e.name));
        if (!saved) throw new ContractError("corrupt-selected");
        const row = closed(parseWireJson(saved.bytes.toString("utf8")), [
            "path",
          ]),
          path = text(row.path, 4096, true);
        if (`${hash(path)}.json` !== e.name)
          throw new ContractError("corrupt-selected");
        if (path !== this.o.cwd && sanitizeText(path, secrets) === path)
          entries.push({ path, current: false });
      }
    } finally {
      directory.closeSync();
    }
    return { kind: "projects", entries };
  }
  command(
    value: WorkbenchCommand,
    caller?: Caller,
  ): WorkbenchResult | Promise<WorkbenchResult> {
    const request = decodeWorkbenchCommand(value);
    if (request.kind === "text-upload") {
      this.o.owner.lease.assert();
      if (this.o.owner.state !== "idle") throw new ContractError("quarantine");
      const epoch =
        request.send.kind === "conversation-input"
          ? request.send.epoch
          : request.send.model.epoch;
      if (epoch !== this.o.owner.lease.registration.epoch)
        throw new ContractError("stale");
      return this.texts.upload(request, caller);
    }
    if (request.kind === "image-upload") {
      this.o.owner.lease.assert();
      if (this.o.owner.state !== "idle") throw new ContractError("quarantine");
      this.contexts.capture(request.send.model);
      if (
        request.send.model.conversation &&
        request.send.model.conversation.id !== request.send.conversationId
      )
        throw new ContractError("stale");
      return this.images.upload(request, caller);
    }
    if (request.kind === "conversation-model") {
      const choice = this.contexts.choose(
        request.location,
        request.expected,
        request.choice,
      );
      this.stream?.emitDirty(["context"], request.location.id);
      return {
        kind: request.kind,
        commandId: request.commandId,
        choice,
      };
    }
    if (request.kind === "restore-model") {
      if (request.epoch !== this.o.owner.lease.registration.epoch)
        throw new ContractError("stale");
      if (request.location) {
        const choice = this.contexts.restore(
          request.location,
          request.expected,
          request.choice,
        );
        this.stream?.emitDirty(["context"], request.location.id);
        return { kind: "accepted", commandId: request.commandId, choice };
      }
      const before = this.o.choice.snapshot();
      if (!before.selected) {
        let choice: ReturnType<CadencePreferences["read"]>;
        try {
          choice =
            preferencesStore(this.o.agentDir, this.o.roleConfig)?.read() ??
            null;
        } catch {
          // An unreadable or unsupported preference is reported, never replaced.
          throw new ContractError("unavailable");
        }
        if (!choice) throw new ContractError("unavailable");
        this.o.choice.choose({ expected: before.version, choice });
      }
      this.stream?.emitDirty(["context"]);
      return { kind: "accepted", commandId: request.commandId };
    }
    if (
      request.kind === "send" ||
      request.kind === "cadence-send" ||
      request.kind === "cadence-exit"
    ) {
      const result = this.send(request, caller);
      // `conversations.send` already emitted conversations/conversation-active/conversation;
      // emit `cadence` only when Cadence mode state may have changed.
      if (request.kind !== "send" || request.exitRevision !== undefined)
        this.stream?.emitDirty(["cadence"], request.conversationId);
      return result;
    }
    if (request.kind === "cadence-mode") {
      const result = this.cadence.setMode(request, caller);
      this.stream?.emitDirty(
        ["cadence", "conversations"],
        request.conversationId,
      );
      return result;
    }
    if (request.kind === "cadence-design-publish") {
      const result = this.cadence.publishDesign(request, caller);
      this.stream?.emitDirty(["cadence"], request.conversationId);
      return result;
    }
    if (request.kind === "cadence-design-edit") {
      const result = this.cadence.editDesign(request, caller);
      this.stream?.emitDirty(["cadence"], request.conversationId);
      return result;
    }
    if (request.kind === "cadence-design-clear") {
      const result = this.cadence.clearDesign(request, caller);
      this.stream?.emitDirty(["cadence"], request.conversationId);
      return result;
    }
    if (request.kind === "reload-models") {
      if (request.location) this.contexts.records.read(request.location);
      return this.o.models
        .reloadCatalog({ refreshNetwork: request.refreshNetwork === true })
        .then(() => ({
          kind: "reloaded-models" as const,
          commandId: request.commandId,
          catalog: request.location
            ? this.contexts.catalog(request.location)
            : this.o.choice.catalog(),
        }));
    }
    if (request.kind === "cadence-preferences-save") {
      const pending = this.contexts?.prepareExplicitPreferenceWrite?.();
      const apply = () => {
        savePreferences(this.workflows.store, request, caller);
        this.stream?.emitDirty(["workflow-active"]);
        return { kind: "accepted" as const, commandId: request.commandId };
      };
      return pending ? pending.then(apply) : apply();
    }
    if (
      request.kind === "workflow-role-change" ||
      request.kind === "workflow-role-save"
    ) {
      const pending =
        request.kind === "workflow-role-save"
          ? this.contexts?.prepareExplicitPreferenceWrite?.()
          : undefined;
      const apply = () => {
        changeRole(this.workflows.store, request, caller);
        this.stream?.emitDirty(["workflow-active"]);
        return { kind: "accepted" as const, commandId: request.commandId };
      };
      return pending ? pending.then(apply) : apply();
    }
    if (request.kind === "workflow-cancel") {
      if (!caller) throw new ContractError("forbidden");
      const result = this.workflows.command(request.commandId, request.epoch, {
        action: "cancel",
        runId: request.runId,
        ...(request.executionId === undefined
          ? {}
          : { executionId: request.executionId }),
      });
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "workflow-resume") {
      if (!caller) throw new ContractError("forbidden");
      this.o.owner.lease.assert();
      const epoch = request.epoch ?? this.o.owner.lease.registration.epoch;
      const result = this.workflows.command(request.commandId, epoch, {
        action: "resume",
        runId: request.runId,
        breakerId: request.breakerId,
        decision: request.decision,
        ...(request.note === undefined ? {} : { note: request.note }),
        ...(request.controlRevision === undefined
          ? {}
          : { controlRevision: request.controlRevision }),
      });
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "workflow-rollback") {
      if (!caller) throw new ContractError("forbidden");
      this.o.owner.lease.assert();
      const epoch = request.epoch ?? this.o.owner.lease.registration.epoch;
      const result = this.workflows.command(request.commandId, epoch, {
        action: "rollback-wave",
        runId: request.runId,
        waveIndex: request.waveIndex,
        ...(request.controlRevision === undefined
          ? {}
          : { controlRevision: request.controlRevision }),
      });
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "workflow-pause") {
      if (!caller) throw new ContractError("forbidden");
      this.o.owner.lease.assert();
      const epoch = request.epoch ?? this.o.owner.lease.registration.epoch;
      const result = this.workflows.command(request.commandId, epoch, {
        action: "pause",
        runId: request.runId,
        mode: request.mode,
        ...(request.executionId === undefined
          ? {}
          : { executionId: request.executionId }),
        ...(request.controlRevision === undefined
          ? {}
          : { controlRevision: request.controlRevision }),
      });
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "workflow-breakpoints") {
      if (!caller) throw new ContractError("forbidden");
      this.o.owner.lease.assert();
      const epoch = request.epoch ?? this.o.owner.lease.registration.epoch;
      const result = this.workflows.command(request.commandId, epoch, {
        action: "breakpoints",
        runId: request.runId,
        breakpoints: request.breakpoints,
        ...(request.controlRevision === undefined
          ? {}
          : { controlRevision: request.controlRevision }),
      });
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "workflow-amend-decision") {
      if (!caller) throw new ContractError("forbidden");
      this.o.owner.lease.assert();
      const epoch = request.epoch ?? this.o.owner.lease.registration.epoch;
      const result = this.workflows.command(request.commandId, epoch, {
        action: "amend-decision",
        runId: request.runId,
        draftDigest: request.draftDigest,
        decision: request.decision,
        ...(request.controlRevision === undefined
          ? {}
          : { controlRevision: request.controlRevision }),
        ...(request.note === undefined ? {} : { note: request.note }),
      });
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "workflow") {
      // The native route reports a provably effect-free refusal as such.
      const delivery =
        request.request.action === "deliver" ? request.request : undefined;
      const conversationId = delivery?.model.conversation?.id;
      if (delivery?.imageGrant?.design && (!conversationId || !this.cadence))
        throw new ContractError("forbidden");
      const result = this.workflows.command(
        request.commandId,
        request.epoch,
        request.request,
        {
          definite: true,
          ...(request.consumedDesign
            ? { consumedDesign: request.consumedDesign }
            : {}),
          ...(request.dismissedDesign
            ? { dismissedDesign: request.dismissedDesign }
            : {}),
          ...(conversationId && delivery && this.cadence
            ? {
                validateAdmission: () =>
                  this.cadence.assertNativeDelivery(
                    conversationId,
                    delivery.plan,
                    request.expectedRevision,
                    request.consumedDesign,
                    delivery.imageGrant,
                  ),
              }
            : {}),
        },
      );
      this.stream?.emitDirty(["workflow-active", "cadence"]);
      return result;
    }
    if (request.kind === "conversation-input")
      return this.input(request, caller);
    if (request.kind === "conversation-input-cancel") {
      const result = this.withdraw(request);
      if (result instanceof Promise)
        return result.then((settled) => {
          this.stream?.emitDirty(["conversation"], request.conversationId);
          return settled;
        });
      this.stream?.emitDirty(["conversation"], request.conversationId);
      return result;
    }
    if (request.kind === "interrupt") {
      this.conversations.interrupt(
        request.conversationId,
        request.turnId,
        request.epoch,
      );
      this.stream?.emitDirty(
        ["conversation", "conversation-active"],
        request.conversationId,
      );
      return { kind: "accepted", commandId: request.commandId };
    }
    if (request.kind === "conversation-rename")
      return Promise.resolve(this.conversations.rename(request)).then(
        (result) => {
          this.stream?.emitDirty(
            ["conversations", "conversation"],
            request.conversationId,
          );
          return result;
        },
      );
    if (request.kind === "conversation-archive") {
      const result = this.conversations.archive(request);
      this.stream?.emitDirty(
        ["conversations", "conversation"],
        request.conversationId,
      );
      return result;
    }
    this.o.owner.lease.assert();
    if (!this.o.projectsEnabled) throw new ContractError("unsupported-context");
    if (this.o.owner.state !== "idle") throw new ContractError("quarantine");
    if (request.epoch !== this.o.owner.lease.registration.epoch)
      throw new ContractError("stale");
    const identity = canonicalJson(request),
      old = this.opening.get(request.commandId);
    if (old) {
      if (old.identity !== identity) throw new ContractError("conflict");
      return old.result;
    }
    // Retain failed/uncertain attempts. Never replay one after eviction/restart.
    if (this.opening.size >= 64) throw new ContractError("capacity");
    const path = this.files.directory(request.path);
    const marker = join(
      this.o.coordination.directory,
      "conversations-v1",
      "project-commands",
      `${request.commandId}.json`,
    );
    const files = this.o.coordination.files;
    if (files.read(marker)) throw new ContractError("receipt-inconclusive");
    if (
      (this.projects() as Extract<WorkbenchResult, { kind: "projects" }>)
        .entries.length >= 128
    )
      throw new ContractError("capacity");
    const result = Promise.resolve().then(
      async (): Promise<WorkbenchResult> => {
        this.o.owner.lease.assert();
        if (this.o.owner.state !== "idle")
          throw new ContractError("quarantine");
        try {
          files.create(marker, identity);
        } catch (error) {
          this.o.owner.quarantine();
          throw error;
        }
        const opened = await openProjectDirectory(
          path,
          this.o.coordination.stateHome,
          this.o.agentDir,
          this.o.hostUrl,
          this.o.roleConfig,
        );
        for (const root of [this.o.cwd, opened.path]) {
          const entry = join(this.projectRoot, `${hash(root)}.json`);
          const saved = files.read(entry);
          if (!saved) files.create(entry, canonicalJson({ path: root }));
          else if (
            saved.bytes.toString("utf8") !== canonicalJson({ path: root })
          )
            throw new ContractError("conflict");
        }
        return { kind: "project", commandId: request.commandId, ...opened };
      },
    );
    this.opening.set(request.commandId, { identity, result });
    // A failed launch can have a live independent owner. Retain the operation's
    // refusal; do not stop/adopt/clean that project as browser error handling.
    this.o.owner.trackAccepted(
      result.then(
        () => ({ status: "settled" }),
        // The directory owner has its own lifetime/locks, just as CLI project
        // open. A navigation refusal must not Stop unrelated current tasks.
        () => ({ status: "settled" }),
      ),
    );
    return result;
  }
}
