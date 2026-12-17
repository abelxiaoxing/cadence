// React's own SSR render-phase updates let us examine the next render with the
// same workspace state. All command transports below are in-memory fixtures.
import {
  act,
  Children,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useMemo,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { newDesign, reviseDesign } from "../../src/service/contracts/design.ts";
import type { ChoiceVersion } from "../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  ChatAttempt,
  ChatPending,
  WorkbenchCommand,
} from "../../src/service/contracts/workbench.ts";
import {
  decodeWorkflowProposal,
  readableWorkflowPlan,
  readStoredPlan,
} from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import type {
  LoadedTurn,
  ReadAttachment,
} from "../../web/src/client/conversation-reader";
import {
  ChatComposer,
  type ChatComposerProps,
} from "../../web/src/components/workspace/ChatComposer";
import {
  ChatTurnView,
  ChatWorkspace,
  type ChatWorkspaceProps,
  type ViewerTicket,
} from "../../web/src/components/workspace/ChatWorkspace";
import { ChatComposerDock } from "../../web/src/components/workspace/chat/ChatComposerDock";
import { ChatHeader } from "../../web/src/components/workspace/chat/ChatHeader";
import { ChatTranscript } from "../../web/src/components/workspace/chat/ChatTranscript";
import { MessageAction } from "../../web/src/components/workspace/MessageActions";
import { WaitingMessages } from "../../web/src/components/workspace/WaitingMessages";
import { currentToasts } from "../../web/src/layout/toasts";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
import { archivedPlans, plan } from "../helpers/workflow-plan";
import { transport } from "./fixtures";

const f = vi.hoisted(() => ({
  state: undefined as CadenceConversation | undefined,
  empty: false,
  pinned: false,
  leaf: "leaf",
  count: 1,
  turns: [] as LoadedTurn[],
  undelivered: [] as ChatAttempt[],
  pending: [] as ChatPending[],
  modeError: false,
  pollPlan: false,
  syncingHead: false,
  commands: [] as string[],
  planPass: undefined as
    | { requested: number; settled: number; refresh(): void }
    | undefined,
  live: undefined as { epoch: string; commandId: string } | undefined,
  catalog: undefined as ChoiceVersion | undefined,
  no: () => {},
}));
vi.mock("../../web/src/client/use-workbench", async (load) => {
  const api = await load<typeof import("../../web/src/client/use-workbench")>();
  const useFixture = (_: unknown, r: { kind: string } | null) => ({
    ...(r?.kind === "cadence-conversation" && f.planPass
      ? {
          refresh: f.planPass.refresh,
          loading: !f.state || f.planPass.requested !== f.planPass.settled,
          revision: f.planPass.settled,
        }
      : { refresh: f.no }),
    error:
      r?.kind === "cadence-conversation" && f.modeError
        ? "unavailable"
        : undefined,
    value:
      r?.kind === "cadence-conversation"
        ? { kind: r.kind, state: f.state }
        : r?.kind === "conversation-context"
          ? {
              kind: r.kind,
              context: {
                id: "chat",
                cwd: "/fixture",
                revision: 0,
                model: {
                  provider: "fixture",
                  model: "fixture",
                  api: "openai-completions",
                  thinking: "low",
                },
              },
            }
          : undefined,
  });
  return {
    ...api,
    useWorkbench: (...args: Parameters<typeof api.useWorkbench>) => {
      const useRead =
        f.pollPlan && args[1]?.kind === "cadence-conversation"
          ? api.useWorkbench
          : useFixture;
      return useRead(...args);
    },
  };
});
vi.mock("../../web/src/client/use-model-catalog", () => ({
  useModelCatalog: () => ({
    catalog: f.catalog && {
      version: f.catalog,
      entries: [],
      status: "complete",
    },
    reread: f.no,
    isCurrent: () => true,
  }),
}));
// As in the production reader, a successful identical poll preserves the summary.
function useFixtureSummary(
  id: string,
  { empty, live, leaf, undelivered }: typeof f,
) {
  const status = live ? "running" : (undelivered.at(-1)?.status ?? "completed");
  return useMemo(
    () =>
      empty
        ? null
        : {
            id,
            title: "Fixture discussion",
            status,
            live,
            origin: "webui",
            leaf,
          },
    [empty, id, status, live, leaf],
  );
}
vi.mock("../../web/src/client/use-conversation", () => ({
  useConversation: (
    _reader: unknown,
    id: string,
    _readable: boolean,
    attachment: ReadAttachment | null,
  ) => ({
    observation: f.syncingHead ? null : attachment,
    summary: useFixtureSummary(id, f),
    pinned: f.pinned,
    leaf: f.empty ? null : f.pinned ? "earlier-leaf" : f.leaf,
    turns: f.turns,
    runs: [],
    pending: f.pending,
    choose: f.no,
    undelivered: f.undelivered,
    commands: f.commands,
    count: f.empty ? 0 : f.count,
    refresh: f.no,
  }),
}));
const proposal = (goal: string, epoch = "fixture") => ({
  id: crypto.randomUUID(),
  digest: "a".repeat(64),
  epoch,
  cwd: "/fixture",
  observation: "b".repeat(64),
  model: {
    epoch,
    accessGeneration: 1,
    catalogId: "catalog",
    configRev: 1,
  },
  plan: { ...plan(), goal },
});

function expandSection(el: ReactNode): ReactNode[] {
  if (!isValidElement<{ children?: ReactNode }>(el)) return [el];
  if (
    el.type === ChatHeader ||
    el.type === ChatTranscript ||
    el.type === ChatComposerDock
  ) {
    const out = (el.type as (p: unknown) => ReactNode)(el.props);
    return isValidElement<{ children?: ReactNode }>(out) &&
      typeof out.type === "symbol"
      ? Children.toArray(out.props.children)
      : [out];
  }
  return [el];
}

function planButton(tree: ReturnType<typeof ChatWorkspace>) {
  const trigger = descendant<{
    className?: string;
    onClick(): void;
    title: string;
    "aria-expanded": boolean;
  }>(tree, (el) => el.props.className === "plan-toggle");
  if (!trigger) throw Error("missing plan toggle in the composer");
  return trigger;
}

function togglePlan(tree: ReturnType<typeof ChatWorkspace>) {
  planButton(tree).onClick();
}

it("opens and closes the current plan at the title, not the stream tail; later discussion, replacement and cold mount start collapsed", () => {
  const first = proposal("First agreement"),
    replacement = proposal("Replacement agreement");
  f.state = {
    id: "chat",
    revision: 1,
    head: "turn-1",
    enabled: true,
    runs: [],
    proposal: first,
  };
  const read = vi.fn(),
    command = vi.fn(),
    prepare = vi.fn();
  const client = new ServiceClient(
    transport({ workbenchRead: read, workbenchCommand: command }),
  );
  const snapshots: ReturnType<typeof ChatWorkspace>[] = [];
  function Probe() {
    const [n, advance] = useState(0);
    const tree = ChatWorkspace({
      client,
      id: "chat",
      workspaceId: "project",
      initialCwd: "/fixture",
      enabled: true,
      actionsReady: false,
      modelAvailability: { status: "stopped" },
      prepareForPlan: prepare,
      onChanged: f.no,
      onReferenceUsed: f.no,
      onModelChanged: f.no,
    });
    snapshots.push(tree);
    if (!f.state) throw Error("missing observation");
    switch (n) {
      case 0:
      case 1:
      case 2:
      case 4:
      case 6:
      case 8:
        togglePlan(tree);
        break;
      case 3:
        f.state = { ...f.state, revision: 2, head: "turn-2" };
        break;
      case 5:
        f.state = { ...f.state, revision: 3, proposal: replacement };
        break;
      case 7:
        f.pinned = true;
        break;
      default:
        return tree;
    }
    advance(n + 1);
    return tree;
  }
  renderToStaticMarkup(<Probe />);
  expect(snapshots).toHaveLength(10);
  for (const [index, tree] of snapshots.entries()) {
    const html = renderToStaticMarkup(tree);
    const expanded = [1, 3, 5, 7, 9].includes(index);
    if (index === 9) {
      expect(html).toContain(
        "Show the latest path before acting on the current plan.",
      );
      expect(html).not.toMatch(
        />Start implementation<|>Restore execution and validate plan</,
      );
    }
    expect(html).toContain(
      expanded ? "Hide current plan" : "View current plan",
    );
    expect(html).not.toMatch(/current-plan-|data-reviewing| inert=/);
    expect(html.split("</header>")[0]).not.toContain("plan-toggle");
    expect(html.includes('class="plan-panel"')).toBe(expanded);
    expect((html.match(/class="workflow-plan"/g) ?? []).length).toBe(
      expanded ? 1 : 0,
    );
    if (expanded) {
      expect(html.indexOf('class="workflow-plan"')).toBeGreaterThan(
        html.indexOf('class="chat-messages"'),
      );
      expect(html).toContain(
        index < 6 ? first.plan.goal : replacement.plan.goal,
      );
      expect(html).not.toContain(
        index < 6 ? replacement.plan.goal : first.plan.goal,
      );
    } else expect(html).not.toContain("Restore execution and validate plan");
  }
  f.pinned = false;
  function Cold() {
    return (
      <ChatWorkspace
        client={client}
        id="chat"
        workspaceId="project"
        enabled
        actionsReady={false}
        modelAvailability={{ status: "stopped" }}
        prepareForPlan={prepare}
        onChanged={f.no}
        onReferenceUsed={f.no}
        onModelChanged={f.no}
      />
    );
  }
  const cold = renderToStaticMarkup(<Cold />);
  expect(cold).toContain("View current plan");
  expect(cold).not.toContain('class="workflow-plan"');
  expect(command).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

function recordedProposal(snapshot: unknown) {
  const p = proposal("Recorded material");
  if (snapshot) p.plan = readStoredPlan(snapshot);
  return p;
}

it.each([...archivedPlans(), null])(
  "snapshot %#: real title disclosure and workspace eligibility under matched and stale bindings",
  (snapshot) => {
    const p = recordedProposal(snapshot);
    f.state = {
      id: "chat",
      revision: 1,
      head: "turn-1",
      enabled: true,
      runs: [],
      proposal: p,
    };
    const command = vi.fn(),
      prepare = vi.fn();
    const client = new ServiceClient(transport({ workbenchCommand: command }));
    for (const disposition of ["approve", "validate", "restore"]) {
      f.catalog = {
        ...p.model,
        catalogId: disposition === "validate" ? "changed" : p.model.catalogId,
      };
      function Probe() {
        const [opened, setOpened] = useState(false);
        const tree = ChatWorkspace({
          client,
          id: "chat",
          workspaceId: "workspace",
          initialCwd: "/fixture",
          enabled: true,
          actionsReady: disposition !== "restore",
          prepareForPlan: prepare,
          modelAvailability: {
            status: "ready",
            epoch: "fixture",
            attachmentVersion: 1,
          },
          onModelChanged: f.no,
          onChanged: f.no,
          onReferenceUsed: f.no,
        });
        if (!opened) {
          togglePlan(tree);
          setOpened(true);
        }
        return tree;
      }
      const html = renderToStaticMarkup(<Probe />);
      const card = html
        .split('class="workflow-plan"')[1]
        ?.split("</section></div>")[0];
      expect(card).toContain(p.plan.goal);
      expect(card).not.toContain(readableWorkflowPlan(p.plan));
      if (snapshot) {
        expect(card).toMatch(
          /class="plan-status" role="status">This plan is read-only; implementation needs a new proposal.<\/p>/,
        );
        expect(card).not.toMatch(
          />Start implementation<|>Validate plan again<|>Restore execution and validate plan</,
        );
      } else {
        const label =
          disposition === "approve"
            ? "Start implementation"
            : disposition === "validate"
              ? "Validate plan again"
              : "Restore execution and validate plan";
        expect(card).toMatch(
          new RegExp(`class="primary"[^>]*>${label}</button>`),
        );
        expect(card).not.toContain('disabled=""');
      }
    }
    f.catalog = undefined;
    expect(command).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  },
);

function composer(tree: ReturnType<typeof ChatWorkspace>) {
  const dock = Children.toArray(tree.props.children)
    .flatMap(expandSection)
    .find(
      (el) =>
        isValidElement<{ className?: string }>(el) &&
        el.props.className === "composer-dock",
    );
  if (!isValidElement<{ children: React.ReactNode }>(dock))
    throw Error("missing dock");
  const editor = Children.toArray(dock.props.children).find(
    (el) => isValidElement(el) && el.type === ChatComposer,
  );
  if (!isValidElement<ChatComposerProps>(editor)) throw Error("missing editor");
  return editor.props;
}

it.each(["clear then type", "full replacement"])(
  "only %s, not a whitespace edit to A's phrase, can confirm approvable B",
  async (reentry) => {
    const model = {
      ...proposal("").model,
      epoch: crypto.randomUUID(),
      catalogId: crypto.randomUUID(),
    };
    const first = decodeWorkflowProposal({
      ...proposal("Ship text export"),
      epoch: model.epoch,
      model,
    });
    const second = decodeWorkflowProposal({
      ...first,
      id: crypto.randomUUID(),
      digest: "c".repeat(64),
      plan: { ...first.plan, goal: "Replace export with import" },
    });
    const state = {
      id: "chat",
      head: "turn-1",
      revision: 1,
      enabled: true,
      proposal: first,
      runs: [],
    };
    f.state = state;
    f.catalog = model;
    const commands: WorkbenchCommand[] = [],
      grant = crypto.randomUUID(),
      prepare = vi.fn();
    let allowB = false;
    const client = new ServiceClient(
      transport({
        workbenchCommand: async (cmd) => {
          commands.push(cmd);
          if (
            !allowB ||
            (cmd.kind !== "cadence-prepare" &&
              cmd.kind !== "cadence-approve") ||
            cmd.conversationId !== state.id ||
            cmd.revision !== 2 ||
            cmd.proposalId !== second.id ||
            cmd.digest !== second.digest
          )
            throw Error("not the reviewed fixture proposal");
          if (commands.length === 1 && cmd.kind === "cadence-prepare")
            return {
              kind: "ok",
              value: {
                kind: "cadence-grant",
                commandId: cmd.commandId,
                revision: 2,
                proposal: second,
                expiresAt: Date.now() + 60_000,
                grant,
              },
            };
          if (
            commands.length === 2 &&
            cmd.kind === "cadence-approve" &&
            cmd.grant === grant
          )
            return {
              kind: "ok",
              value: { kind: "accepted", commandId: cmd.commandId },
            };
          throw Error("unexpected command");
        },
      }),
    );
    const phrase = "按计划实施";
    let submit: (() => void) | undefined;
    const reviewed: ReturnType<typeof ChatWorkspace>[] = [];
    function Probe() {
      const [step, advance] = useState(0);
      const tree = ChatWorkspace({
        client,
        id: "chat",
        workspaceId: first.id,
        initialCwd: "/fixture",
        enabled: true,
        modelAvailability: {
          status: "ready",
          epoch: model.epoch,
          attachmentVersion: 1,
        },
        prepareForPlan: prepare,
        prepareForSend: prepare,
        onModelChanged: f.no,
        onChanged: f.no,
        onReferenceUsed: f.no,
      });
      const edit = composer(tree),
        title = planButton(tree),
        field = useField(edit);
      const refused = (expected: string) => {
        expect(edit.canSend).toBe(true);
        expect(edit.draft).toBe(expected);
        const before = currentToasts().at(-1)?.id;
        field.key("Enter");
        expect(currentToasts().at(-1)?.id).not.toBe(before);
        expect(currentToasts().at(-1)?.text).toContain(
          "Use Start implementation on the plan card",
        );
        expect(commands).toEqual([]);
        expect(prepare).not.toHaveBeenCalled();
      };
      switch (step) {
        case 0:
          title.onClick();
          break;
        case 1:
          reviewed.push(tree);
          field.change(phrase);
          break;
        case 2:
          expect(edit.draft).toBe(phrase);
          f.state = { ...state, revision: 2, proposal: second };
          break;
        case 3:
        case 4:
          expect(title.title).toBe(second.plan.goal);
          expect(title["aria-expanded"]).toBe(step === 4);
          refused(phrase);
          if (step === 3) title.onClick();
          else {
            reviewed.push(tree);
            field.change(`${phrase} `, "insertText", " ");
          }
          break;
        case 5:
          refused(`${phrase} `);
          field.change(phrase, "deleteContentBackward");
          break;
        case 6:
          refused(phrase);
          field.change(`${phrase}\n`, "insertLineBreak");
          break;
        case 7:
          refused(`${phrase}\n`);
          field.change(phrase, "deleteContentBackward");
          break;
        case 8:
          refused(phrase);
          field.change(phrase.slice(0, -1), "deleteContentBackward");
          break;
        case 9:
          field.change(phrase, "insertText", phrase.slice(-1));
          break;
        case 10:
          refused(phrase);
          if (reentry === "clear then type")
            field.change("", "deleteContentBackward");
          else field.change(phrase, "insertText", phrase); // replace even identical text
          break;
        case 11:
          if (reentry === "clear then type") {
            expect(edit.draft).toBe("");
            field.change(phrase.slice(0, -1));
          }
          break;
        case 12:
          if (reentry === "clear then type")
            field.change(phrase, "insertText", phrase.slice(-1));
          break;
        case 13:
          // Whitespace must not lose B's own binding either.
          field.change(` ${phrase}`, "insertText", " ");
          break;
        case 14:
          // A poll returns new objects, not a new proposal or grant.
          f.state = structuredClone(f.state);
          f.catalog = structuredClone(f.catalog);
          break;
        default:
          expect(edit.draft).toBe(` ${phrase}`);
          submit = () => field.key("Enter");
          return tree;
      }
      advance(step + 1);
      return tree;
    }
    try {
      renderToStaticMarkup(<Probe />);
      expect(commands).toEqual([]);
      expect(reviewed).toHaveLength(2);
      for (const tree of reviewed)
        expect(renderToStaticMarkup(tree)).toMatch(
          /class="primary"(?![^>]*disabled)[^>]*>Start implementation</,
        );
      if (!submit) throw Error("missing confirmation field");
      allowB = true;
      submit();
      expect(commands).toEqual([]);
      const confirm = descendant<{ onApprove(): void }>(
        reviewed[1],
        (e) => typeof e.props.onApprove === "function",
      );
      if (!confirm) throw Error("missing confirmation");
      confirm.onApprove();
      confirm.onApprove();
      await vi.waitFor(() =>
        expect(commands).toEqual([
          expect.objectContaining({
            kind: "cadence-prepare",
            proposalId: second.id,
            digest: second.digest,
            conversationId: "chat",
            revision: 2,
          }),
          expect.objectContaining({
            kind: "cadence-approve",
            proposalId: second.id,
            digest: second.digest,
            conversationId: "chat",
            revision: 2,
            grant,
          }),
        ]),
      );
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      f.catalog = undefined;
    }
  },
);

// Drive the composer's textarea handlers, retaining its recall cursor when the
// workspace re-renders. The native events here are fixtures, not a browser.
function useField(props: ChatComposerProps) {
  const form = ChatComposer(props);
  const field = Children.toArray(form.props.children).find(
    (el) => isValidElement(el) && el.type === "textarea",
  );
  if (
    !isValidElement<{
      onInput(event: unknown): void;
      onKeyDown(event: unknown): void;
    }>(field)
  )
    throw Error("missing textarea");
  const target = (value: string) => ({
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
  });
  return {
    change(
      value: string,
      inputType = "insertText",
      data: string | null = null,
    ) {
      field.props.onInput({
        currentTarget: target(value),
        nativeEvent: { inputType, data },
      });
    },
    key(key: string, altKey = false) {
      field.props.onKeyDown({
        key,
        altKey,
        currentTarget: target(props.draft),
        nativeEvent: {},
        preventDefault() {},
      });
    },
  };
}

function pressEnter(props: ChatComposerProps, altKey = false) {
  let field: ReturnType<typeof useField> | undefined;
  function Keys() {
    field = useField(props);
    return null;
  }
  renderToStaticMarkup(<Keys />);
  if (!field) throw Error("missing Enter handler");
  field.key("Enter", altKey);
}

function usePhraseWorkspace(
  client: ServiceClient,
  prepare: () => Promise<void>,
  preparePlan = prepare,
  reference?: string,
  view: { hidden?: boolean; id?: string } = {},
) {
  return ChatWorkspace({
    client,
    id: "chat",
    ...view,
    workspaceId: "workspace",
    initialCwd: "/fixture",
    enabled: true,
    modelAvailability: {
      status: "ready",
      epoch: f.state?.proposal?.epoch ?? "fixture",
      attachmentVersion: 1,
    },
    prepareForPlan: preparePlan,
    prepareForSend: prepare,
    reference,
    onModelChanged: f.no,
    onChanged: f.no,
    onReferenceUsed: f.no,
  });
}

it("renders pending send and approval observations as transcript notes without announcing a send", () => {
  const client = new ServiceClient(transport());
  const prepare = vi.fn(async () => {});
  f.state = {
    id: "chat",
    revision: 1,
    enabled: true,
    head: "turn-1",
    proposal: null,
    runs: [],
  };
  type Region = "chat-messages";
  function Probe({
    region,
    ...props
  }: Partial<
    Pick<
      ComponentProps<typeof ChatTranscript>,
      "unconfirmedCommandId" | "approving" | "error"
    >
  > & { region?: Region }) {
    const tree = usePhraseWorkspace(client, prepare);
    const transcript = Children.toArray(tree.props.children).find(
      (el) => isValidElement(el) && el.type === ChatTranscript,
    );
    if (!isValidElement<ComponentProps<typeof ChatTranscript>>(transcript))
      throw Error("missing transcript");
    const wrap = ChatTranscript({ ...transcript.props, ...props });
    if (!region) return wrap;
    expect(wrap.props.className).toBe("chat-messages-wrap");
    const panel = Children.toArray(wrap.props.children).find(
      (el) =>
        isValidElement<{ className?: string }>(el) &&
        el.props.className === region,
    );
    if (!isValidElement(panel))
      throw Error(`missing transcript region: ${region}`);
    return panel;
  }
  const sendId = crypto.randomUUID(),
    approvalId = crypto.randomUUID();
  const send = renderToStaticMarkup(
    <Probe unconfirmedCommandId={sendId} approving="" />,
  );
  const approval = renderToStaticMarkup(
    <Probe unconfirmedCommandId="" approving={approvalId} />,
  );
  const neither = renderToStaticMarkup(
    <Probe unconfirmedCommandId="" approving="" />,
  );
  const paragraph = (html: string, text: string) =>
    html.match(/<p\b[^>]*>.*?<\/p>/gs)?.find((p) => p.includes(text));
  const sendLabel = "Send outcome not yet confirmed:";
  const approvalLabel = "Checking approval request";
  const sendNote = paragraph(send, `${sendLabel} <code>${sendId}</code>`);
  expect(sendNote).toContain('class="transcript-note"');
  expect(sendNote).toContain('<button type="button">Refresh</button>');
  expect(sendNote).not.toContain('role="status"');
  expect(send).not.toContain(approvalLabel);
  const approvalNote = paragraph(
    approval,
    `${approvalLabel} ${approvalId}; it is not sent again.`,
  );
  expect(approvalNote).toContain('class="transcript-note"');
  expect(approvalNote).toContain('role="status"');
  expect(approval).not.toContain(sendLabel);
  expect(neither).not.toContain(sendLabel);
  expect(neither).not.toContain(approvalLabel);
  const modeNote = paragraph(
    neither,
    "Cadence stays on for this conversation until you explicitly exit.",
  );
  expect(modeNote).toContain('class="transcript-note"');
  expect(modeNote).not.toContain('role="status"');

  const notice = "Saved conversation notice";
  const error = "Plan action failed";
  f.state = { ...f.state, notice, proposal: proposal("Review this plan") };
  const section = (region: Region) =>
    renderToStaticMarkup(<Probe region={region} error={error} />);
  const expectBanner = (html: string, text: string) => {
    const alert = paragraph(html, text);
    expect(alert).toContain('role="alert"');
    expect(alert).toContain('class="banner-notice"');
  };
  const chat = section("chat-messages");
  expectBanner(chat, notice);
  expectBanner(chat, error);
  expect(chat).not.toContain("inert");
});

function discussionFixture(
  version: ChoiceVersion,
  epoch: string = crypto.randomUUID(),
) {
  const prepare = vi.fn(async () => {});
  const command = vi.fn(async (cmd: WorkbenchCommand) => ({
    kind: "ok",
    value: { kind: "accepted", commandId: cmd.commandId },
  }));
  const client = new ServiceClient(transport({ workbenchCommand: command }));
  const model = vi.spyOn(client, "models").mockResolvedValue({
    kind: "ok",
    value: {
      status: "complete",
      withheld: 0,
      remembered: null,
      entries: [],
      version: {
        ...version,
        epoch,
        catalogId: crypto.randomUUID(),
        conversation: { id: "chat", cwd: "/fixture" },
      },
      selected: {
        provider: "fixture",
        model: "fixture",
        api: "openai-completions",
        thinking: "low",
        sourceSelectionId: crypto.randomUUID(),
      },
    },
  });
  return { client, command, prepare, model };
}

it.each(archivedPlans())(
  "snapshot %#: submitting to the collapsed read-only proposal explains the refusal; discussion still sends",
  async (snapshot) => {
    const p = recordedProposal(snapshot);
    f.state = {
      id: "chat",
      revision: 1,
      enabled: true,
      head: "turn-1",
      proposal: p,
      runs: [],
    };
    const { client, prepare, command, model } = discussionFixture(p.model);
    const phrase = "按计划实施",
      text = "Discuss another option.";
    let discussion: ChatComposerProps | undefined;
    function Probe() {
      const [step, advance] = useState(0);
      const tree = usePhraseWorkspace(client, prepare),
        editor = composer(tree);
      expect(planButton(tree)["aria-expanded"]).toBe(false);
      if (!step) editor.onDraft(phrase);
      else if (step === 1) {
        const before = currentToasts().at(-1)?.id;
        expect(editor.canSend).toBe(true);
        editor.onSend();
        expect(currentToasts().at(-1)).toMatchObject({
          level: "error",
          text: "This plan is read-only; implementation needs a new proposal.",
        });
        expect(currentToasts().at(-1)?.id).not.toBe(before);
      } else if (step === 2) {
        expect(editor.draft).toBe(phrase);
        editor.onDraft(text);
      } else {
        discussion = editor;
        return tree;
      }
      advance(step + 1);
      return tree;
    }
    renderToStaticMarkup(<Probe />);
    expect(command).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    if (!discussion) throw Error("missing discussion editor");
    pressEnter(discussion);
    await vi.waitFor(() =>
      expect(command.mock.calls.map(([c]) => c)).toEqual([
        expect.objectContaining({
          kind: "cadence-send",
          intent: "message",
          text,
        }),
      ]),
    );
  },
);

const phrase = "按计划实施";
const discussionText = "Discuss another option.";

function historyFixture(prompt: string, coldDraft?: string) {
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) =>
      key === "cadence:prompt-history:workspace"
        ? JSON.stringify([prompt])
        : key === "cadence:draft:workspace:chat"
          ? (coldDraft ?? null)
          : null,
  });
}

it.each(["historyUndo", "historyRedo", "Escape", "ArrowDown"])(
  "%s restores A's text but not B's approval",
  (restore) => {
    const a = proposal("First agreement"),
      b = proposal("Replacement agreement");
    const state = {
      id: "chat",
      head: "turn-1",
      enabled: true,
      revision: 1,
      runs: [],
      proposal: a,
    };
    f.state = state;
    f.catalog = b.model;
    const native = restore.startsWith("history");
    const { client, command, prepare, model } = discussionFixture(b.model);
    historyFixture(native ? discussionText : phrase);
    function Probe() {
      const [step, advance] = useState(0);
      const tree = usePhraseWorkspace(client, prepare),
        edit = composer(tree),
        field = useField(edit);
      switch (step) {
        case 0:
          togglePlan(tree);
          break;
        case 1:
          field.change(phrase);
          break;
        case 2:
          expect(edit.draft).toBe(phrase);
          if (native)
            field.change(
              discussionText,
              restore === "historyRedo" ? "historyUndo" : "insertText",
            );
          else field.key("ArrowUp");
          break;
        case 3:
          expect(edit.draft).toBe(native ? discussionText : phrase);
          if (native) field.change(phrase, restore);
          else {
            // A history selection never inherits even the currently reviewed A.
            field.key("Enter");
            expect(currentToasts().at(-1)?.text).toContain(
              "Use Start implementation on the plan card",
            );
          }
          break;
        case 4:
          if (native) {
            // A is still displayed and actionable: native history can
            // restore text, but never the source of a plan confirmation.
            expect(edit.draft).toBe(phrase);
            const before = currentToasts().at(-1)?.id;
            field.key("Enter");
            expect(currentToasts().at(-1)?.id).not.toBe(before);
            expect(currentToasts().at(-1)?.text).toContain(
              "Use Start implementation on the plan card",
            );
            field.change(discussionText, "insertText", discussionText);
          }
          f.state = { ...state, revision: 2, proposal: b };
          break;
        case 5:
          togglePlan(tree);
          break;
        case 6:
          expect(planButton(tree)).toMatchObject({
            title: b.plan.goal,
            "aria-expanded": true,
          });
          if (native) field.change(phrase, restore);
          else field.key(restore);
          break;
        case 7:
          expect(edit.canSend).toBe(true);
          expect(edit.draft).toBe(phrase);
          field.key("Enter");
          expect(currentToasts().at(-1)?.text).toContain(
            "Use Start implementation on the plan card",
          );
          // The same old text must not fall back to an ordinary Send, even
          // when the native restoration happens after the mode has changed.
          if (native)
            field.change(discussionText, "insertText", discussionText);
          f.state = { ...state, revision: 3, enabled: false, proposal: null };
          break;
        case 8:
          if (native) field.change(phrase, restore);
          break;
        case 9:
          expect(edit.draft).toBe(phrase);
          field.key("Enter");
          expect(currentToasts().at(-1)?.text).toBe(
            "No plan is awaiting approval.",
          );
          break;
        default:
          expect(edit.draft).toBe(phrase);
          return null;
      }
      advance(step + 1);
      return null;
    }
    try {
      renderToStaticMarkup(<Probe />);
      expect(command).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(model).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      f.catalog = undefined;
    }
  },
);

it.each([
  "historyUndo",
  "historyRedo",
  "complete restored prefix",
  "Escape",
  "ArrowDown",
  "remove image",
])(
  "%s: a phrase typed as ordinary discussion sends once as its original text",
  async (restore) => {
    f.state = {
      id: "chat",
      head: "turn-1",
      enabled: false,
      revision: 1,
      runs: [],
      proposal: null,
    };
    const { client, command, prepare } = discussionFixture(proposal("").model);
    const image = new File(["image fixture"], "example.png", {
      type: "image/png",
    });
    // Down/Escape leave the selected prompt and return to our parked draft.
    const recalled = "approve and execute";
    historyFixture(recalled);
    let submit: (() => void) | undefined;
    function Probe() {
      const [step, advance] = useState(0);
      const edit = composer(usePhraseWorkspace(client, prepare)),
        field = useField(edit);
      if (restore === "remove image") {
        if (step === 0) edit.onAddImages([image]);
        if (step === 1) {
          expect(edit.images).toEqual([image]);
          field.change(phrase);
        }
        if (step === 2) edit.onRemoveImage(image);
      } else if (restore === "complete restored prefix") {
        if (step === 0) field.change("按计划", "insertText", "按计划");
        if (step === 1)
          field.change(discussionText, "insertText", discussionText);
        if (step === 2) field.change("按计划", "historyUndo");
        if (step === 3) {
          expect(edit.draft).toBe("按计划");
          field.change(phrase, "insertText", "实施");
        }
      } else if (restore === "historyUndo" || restore === "historyRedo") {
        const redo = restore === "historyRedo";
        if (step === 0) field.change(redo ? discussionText : phrase);
        if (step === 1) {
          const replacement = redo ? phrase : discussionText;
          field.change(replacement, "insertText", replacement);
        }
        if (step === 2)
          field.change(redo ? discussionText : phrase, "historyUndo");
        if (step === 3 && redo) {
          expect(edit.draft).toBe(discussionText);
          field.change(phrase, "historyRedo");
        }
      } else {
        if (step === 0) field.change(phrase);
        if (step === 1) field.key("ArrowUp");
        if (step === 2) {
          expect(edit.draft).toBe(recalled);
          field.key(restore);
        }
      }
      if (
        step ===
        (restore === "historyRedo" || restore === "complete restored prefix"
          ? 4
          : 3)
      ) {
        expect(edit.canSend).toBe(true);
        expect(edit.images).toEqual([]);
        expect(edit.draft).toBe(phrase);
        submit = () => field.key("Enter");
        return null;
      }
      advance(step + 1);
      return null;
    }
    try {
      renderToStaticMarkup(<Probe />);
      expect(prepare).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      if (!submit) throw Error("missing ordinary Send");
      submit();
      await vi.waitFor(() =>
        expect(command.mock.calls.map(([c]) => c)).toEqual([
          expect.objectContaining({
            kind: "send",
            text: phrase,
            conversationId: "chat",
          }),
        ]),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

// Keep the same React state across deferred transport replies. The probe
// renders no host nodes; browser layout and trusted keys are observed separately.
function descendant<P>(
  children: ReactNode,
  match: (e: ReactElement<P>) => boolean,
): P | undefined {
  for (const child of Children.toArray(children).flatMap(expandSection)) {
    if (!isValidElement<P & { children?: ReactNode }>(child)) continue;
    if (match(child)) return child.props;
    const nested = descendant<P>(child.props.children, match);
    if (nested) return nested;
  }
}

// Minimal ReactDOM host for the mounted disclosure tests. React owns all
// mutations and event handlers; assertions only walk the committed children.
class HostDocument extends EventTarget {
  activeElement: HostNode | null = null;
  createElement(tag: string) {
    return new HostNode(this, tag.toUpperCase());
  }
  createElementNS(ns: string, tag: string) {
    return new HostNode(this, tag, ns);
  }
  createTextNode(text: string) {
    const node = new HostNode(this, "#text");
    node.nodeValue = text;
    return node;
  }
}

class HostNode extends EventTarget {
  constructor(
    readonly ownerDocument: HostDocument,
    readonly tagName: string,
    readonly namespaceURI = "http://www.w3.org/1999/xhtml",
  ) {
    super();
  }
  get nodeType() {
    return this.tagName === "#text" ? 3 : 1;
  }
  get nodeName() {
    return this.tagName;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  readonly style = { setProperty: f.no };
  readonly scrollHeight = 64;
  readonly clientHeight = 64;
  getBoundingClientRect() {
    return { top: 0, bottom: 64, height: 64 };
  }
  private readonly attrs = new Map<string, string>();
  setAttribute(key: string, value: string) {
    this.attrs.set(key, String(value));
  }
  getAttribute(key: string) {
    return this.attrs.get(key) ?? null;
  }
  removeAttribute(key: string) {
    this.attrs.delete(key);
  }
  readonly children: HostNode[] = [];
  nodeValue = "";
  parentNode: HostNode | null = null;
  get firstChild() {
    return this.children[0] ?? null;
  }
  get lastChild() {
    return this.children.at(-1) ?? null;
  }
  get textContent(): string {
    return this.nodeValue + this.children.map((n) => n.textContent).join("");
  }
  set textContent(text: string) {
    while (this.firstChild) this.removeChild(this.firstChild);
    if (text) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  insertBefore(node: HostNode, sibling: HostNode | null) {
    node.parentNode?.removeChild(node);
    const at = sibling ? this.children.indexOf(sibling) : this.children.length;
    if (at < 0) throw Error("insert before missing sibling");
    this.children.splice(at, 0, node);
    node.parentNode = this;
  }
  appendChild(node: HostNode) {
    this.insertBefore(node, null);
  }
  removeChild(node: HostNode) {
    const at = this.children.indexOf(node);
    if (at < 0) throw Error("remove missing child");
    this.children.splice(at, 1);
    node.parentNode = null;
  }
  matches(selector: string) {
    return selector.startsWith(".")
      ? this.getAttribute("class")?.split(" ").includes(selector.slice(1))
      : this.tagName.toLowerCase() === selector;
  }
  closest(selector: string): HostNode | null {
    return this.matches(selector)
      ? this
      : (this.parentNode?.closest(selector) ?? null);
  }
  querySelectorAll(selector: string): HostNode[] {
    return this.children.flatMap((n) => [
      ...(n.matches(selector) ? [n] : []),
      ...n.querySelectorAll(selector),
    ]);
  }
  one(selector: string) {
    const found = this.querySelectorAll(selector);
    expect(found, selector).toHaveLength(1);
    return found[0];
  }
  // Deliver the native event to React's delegated listener on the container.
  fire(type: string, target: string | HostNode) {
    const native = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(native, "target", {
      value: typeof target === "string" ? this.one(target) : target,
    });
    return act(async () => {
      this.dispatchEvent(native);
    });
  }
}

function recoveryRoot(
  container = new HostDocument().createElement("div"),
  storage = new Map<string, string>(),
) {
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("document", container.ownerDocument);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      document: container.ownerDocument,
      location: new URL("http://localhost/app"),
      HTMLIFrameElement: class {},
      matchMedia: () => ({ matches: false }),
      innerWidth: 1024,
      innerHeight: 768,
    }),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", f.no);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return createRoot(container as unknown as HTMLElement);
}

function expectPlan(
  tree: ReturnType<typeof ChatWorkspace>,
  goal: string,
  open: boolean,
) {
  const title = planButton(tree);
  expect(title.title).toBe(goal);
  expect(title["aria-expanded"]).toBe(open);
  const html = renderToStaticMarkup(tree);
  expect(html.match(/class="plan-panel"/g) ?? []).toHaveLength(open ? 1 : 0);
  expect(html.match(/class="workflow-plan"/g) ?? []).toHaveLength(open ? 1 : 0);
  if (open) {
    const panel = html.slice(html.indexOf('class="plan-panel"'), html.length);
    expect(panel).toContain(goal);
  }
}

type Proposal = NonNullable<CadenceConversation["proposal"]>;

function planSnapshot(
  head: string | null,
  proposal: Proposal | null,
  revision: number,
): CadenceConversation {
  return { id: "chat", enabled: true, head, proposal, revision, runs: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function mountedWorkspace(
  epoch?: string,
  storage?: Map<string, string>,
  Workspace = ChatWorkspace,
) {
  const fixture = discussionFixture(proposal("").model, epoch);
  const container = new HostDocument().createElement("div");
  const root = recoveryRoot(container, storage);
  // Like useWorkbench, refresh retains the displayed value. Tests deliver the
  // new pass explicitly, independently of the chat head and command receipt.
  const pass = {
    requested: 0,
    settled: 0,
    refresh: () => {
      pass.requested++;
    },
  };
  f.planPass = pass;
  const connection = {
    status: "ready" as const,
    epoch: epoch ?? "fixture",
    attachmentVersion: 1,
  };
  const props: Partial<
    Pick<
      ChatWorkspaceProps,
      | "viewer"
      | "modelAvailability"
      | "actionsReady"
      | "prepareForSend"
      | "prepareForPlan"
      | "readSelected"
      | "onChanged"
    >
  > = {};
  const render = (id = "chat", hidden = false) =>
    root.render(
      <Workspace
        key={id}
        id={id}
        client={fixture.client}
        enabled
        hidden={hidden}
        workspaceId="workspace"
        initialCwd="/fixture"
        mobile
        modelAvailability={{ ...connection }}
        prepareForPlan={fixture.prepare}
        prepareForSend={fixture.prepare}
        onModelChanged={f.no}
        onChanged={f.no}
        onReferenceUsed={f.no}
        {...props}
      />,
    );
  const draw = (id = "chat", hidden = false) =>
    act(async () => render(id, hidden));
  return {
    ...fixture,
    container,
    props,
    render,
    draw,
    pass,
    connection,
    async read(state: CadenceConversation) {
      f.state = state;
      pass.settled = pass.requested;
      await draw(state.id);
    },
    async remount() {
      await act(async () => root.render(null));
      await draw();
    },
    toggle: () => container.fire("click", ".plan-toggle"),
    disclosure(plan: Proposal | null, open: boolean, prior?: Proposal) {
      const panels = container.querySelectorAll(".plan-panel");
      const cards = container.querySelectorAll(".workflow-plan");
      expect(panels).toHaveLength(open ? 1 : 0);
      expect(cards).toHaveLength(open ? 1 : 0);
      if (!plan) {
        expect(container.querySelectorAll(".plan-toggle")).toHaveLength(0);
        return;
      }
      const title = container.one(".composer-dock").one(".plan-toggle");
      expect(title.getAttribute("title")).toBe(plan.plan.goal);
      expect(title.getAttribute("aria-expanded")).toBe(String(open));
      if (open) {
        expect(title.getAttribute("aria-controls")).toBe(
          panels[0].getAttribute("id"),
        );
        expect(panels[0].one(".workflow-plan")).toBe(cards[0]);
        expect(cards[0].textContent).not.toContain(
          readableWorkflowPlan(plan.plan),
        );
        expect(cards[0].textContent).toContain(plan.plan.goal);
        expect(cards[0].querySelectorAll(".plan-binding")).toHaveLength(0);
      }
      if (prior) expect(container.textContent).not.toContain(prior.plan.goal);
    },
    passive() {
      expect(fixture.command).not.toHaveBeenCalled();
      expect(fixture.prepare).not.toHaveBeenCalled();
    },
    async close() {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      f.planPass = undefined;
      f.pollPlan = f.syncingHead = false;
      f.commands = [];
      f.live = undefined;
      f.empty = f.modeError = f.pinned = false;
      f.leaf = "leaf";
      f.count = 1;
    },
  };
}

it.each([
  "during the reply",
  "on settlement",
  "without an intermediate plan poll",
])(
  "opens the first published proposal %s, once, without a command",
  async (when) => {
    const p = proposal("First published agreement");
    const ui = mountedWorkspace();
    f.empty = true;
    f.state = {
      id: "chat",
      revision: 0,
      head: null,
      enabled: false,
      proposal: null,
      runs: [],
    };
    try {
      await ui.draw(); // a trusted, not-yet-started conversation
      ui.disclosure(null, false);
      f.empty = false;
      const head = crypto.randomUUID();
      f.live = { commandId: head, epoch: p.epoch };
      f.commands = [head];
      await ui.draw();
      if (when !== "without an intermediate plan poll")
        await ui.read(planSnapshot(head, null, 1));
      if (when === "on settlement") f.live = undefined;
      await ui.read(planSnapshot(head, p, 2));
      ui.disclosure(p, false);
      await ui.toggle(); // a live command from another tab is not this view's Send
      ui.disclosure(p, true);
      f.live = undefined;
      f.leaf = "final-leaf";
      f.count++;
      await ui.read(planSnapshot(head, p, 3));
      ui.disclosure(p, true);
      await ui.toggle();
      ui.disclosure(p, false);
      await ui.read(planSnapshot(head, p, 3));
      ui.disclosure(p, false);
      await ui.toggle();
      ui.disclosure(p, true);
      f.live = { commandId: crypto.randomUUID(), epoch: p.epoch };
      await ui.read(planSnapshot(f.live.commandId, p, 4)); // discussion only
      ui.disclosure(p, false);
      ui.passive();
    } finally {
      await ui.close();
    }
  },
);

it.each([
  "delayed first read",
  "switch conversation",
  "unmatched head",
  "revalidation",
])("%s does not disclose a saved or revalidated proposal", async (path) => {
  const a = proposal("Saved agreement"),
    b = proposal("Updated agreement");
  const ui = mountedWorkspace();
  const live = { commandId: crypto.randomUUID(), epoch: a.epoch };
  const base: CadenceConversation = {
    id: "chat",
    revision: 1,
    head: live.commandId,
    enabled: true,
    proposal: a,
    runs: [],
  };
  f.state = path === "delayed first read" ? undefined : base;
  f.live = live;
  try {
    await ui.draw();
    ui.disclosure(f.state?.proposal ?? null, false);
    if (path === "switch conversation") await ui.read({ ...base, id: "other" });
    const next = {
      ...base,
      revision: 2,
      head: path === "unmatched head" ? "different-turn" : live.commandId,
      proposal: path === "revalidation" ? { ...b, revalidatedFrom: a.id } : b,
    };
    await ui.read(next);
    ui.disclosure(b, false, a);
    await ui.read({ ...next, head: live.commandId, revision: 3 });
    ui.disclosure(b, false, a);
    ui.passive();
  } finally {
    await ui.close();
  }
});

it.each(["network reconnect", "new attachment", "failed plan GET"])(
  "%s: the first successful plan read is a baseline, not a publication",
  async (gap) => {
    const a = proposal("Saved before disconnect"),
      b = proposal("Published during disconnect"),
      c = proposal("Published after reconnect");
    const id = crypto.randomUUID();
    const head = crypto.randomUUID();
    const ui = mountedWorkspace();
    // Exercise useWorkbench's real cached value, error clearing and pass retirement.
    // The conversation stays selected and its live summary is retained throughout.
    f.pollPlan = true;
    f.live = { commandId: head, epoch: ui.connection.epoch };
    let current: CadenceConversation | null = {
      ...planSnapshot(head, a, 1),
      id,
    };
    let reads = 0;
    vi.spyOn(ui.client, "workbenchRead").mockImplementation(async (request) => {
      if (request.kind === "cadence-conversation" && request.id === id) {
        reads++;
        if (current)
          return { kind: "ok", value: { kind: request.kind, state: current } };
      }
      return { kind: "error", error: publicError("unavailable") };
    });
    vi.useFakeTimers();
    const poll = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    try {
      await ui.draw(id);
      ui.disclosure(a, false);
      if (gap === "failed plan GET") {
        current = null;
        await poll();
        ui.disclosure(a, false); // the failed GET retained A for the title
      } else if (gap === "network reconnect") {
        vi.stubGlobal("navigator", { onLine: false });
        await act(async () => {
          window.dispatchEvent(new Event("offline"));
        });
      }
      current = { ...planSnapshot(head, b, 2), id };
      const before = reads;
      if (gap === "new attachment") {
        ui.connection.attachmentVersion++;
        f.syncingHead = true;
        await ui.draw(id);
      } else if (gap === "network reconnect") {
        vi.stubGlobal("navigator", { onLine: true });
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
      }
      if (reads === before) await poll();
      expect(reads).toBe(before + 1);
      ui.disclosure(b, false, a);
      f.syncingHead = false;
      await ui.draw(id);
      await ui.toggle();
      ui.disclosure(b, true);
      await ui.toggle();
      ui.disclosure(b, false);
      current = { ...planSnapshot(head, c, 3), id };
      await poll();
      ui.disclosure(c, false, b);
      ui.passive();
    } finally {
      await ui.close();
      vi.useRealTimers();
    }
  },
);

it.each([false, true])(
  "skipping entry at a nonzero revision (previous head enabled: %s)",
  async (enabled) => {
    const b = proposal("First proposal since exit");
    const previous = crypto.randomUUID();
    const head = crypto.randomUUID();
    const revision = 6;
    const ui = mountedWorkspace();
    try {
      await ui.read({ ...planSnapshot(previous, null, revision), enabled });
      ui.disclosure(null, false);
      // Another tab starts T. The chat observes it live but the plan poll
      // skips T's entry write and only returns after the next write.
      f.commands = [head];
      f.live = { commandId: head, epoch: b.epoch };
      await ui.draw();
      const published = planSnapshot(head, b, revision + 2);
      await ui.read(published);
      ui.disclosure(b, false);
      if (!enabled) {
        await ui.toggle();
        ui.disclosure(b, true);
        await ui.toggle();
        ui.disclosure(b, false);
        await ui.read(structuredClone(published));
        ui.disclosure(b, false);
        await ui.toggle();
        ui.disclosure(b, true);
      }
      f.live = undefined;
      f.leaf = "settled-leaf";
      f.count++;
      await ui.draw();
      ui.disclosure(b, !enabled);
      await ui.read(structuredClone(published));
      ui.disclosure(b, !enabled);
      ui.passive();
    } finally {
      await ui.close();
    }
  },
);

it.each(["simultaneously", "later"])(
  "a skipped T1/A → T2/B read stays closed when live T2 arrives %s",
  async (when) => {
    const a = proposal("Earlier proposal"),
      b = proposal("Inherited proposal");
    const ui = mountedWorkspace();
    f.live = { commandId: "T1", epoch: a.epoch };
    try {
      await ui.read(planSnapshot("T1", a, 1));
      ui.disclosure(a, false);
      // T1 published B between reads. The chat head T2 only inherited it.
      if (when === "simultaneously")
        f.live = { commandId: "T2", epoch: b.epoch };
      await ui.read(planSnapshot("T2", b, 3));
      ui.disclosure(b, false, a);
      f.live = { commandId: "T2", epoch: b.epoch };
      await ui.draw();
      ui.disclosure(b, false);
      await ui.read(planSnapshot("T2", b, 4));
      ui.disclosure(b, false);
      ui.passive();
    } finally {
      await ui.close();
    }
  },
);

it.each(["close", "close and reopen"])(
  "observed T2/A → T2/B opens once; %s during streaming survives settlement",
  async (choice) => {
    const a = proposal("Earlier proposal"),
      b = proposal("Replacement proposal");
    const ui = mountedWorkspace();
    f.live = { commandId: "T1", epoch: a.epoch };
    try {
      await ui.read(planSnapshot("T1", a, 1));
      f.live = { commandId: "T2", epoch: b.epoch };
      await ui.read(planSnapshot("T2", a, 2));
      ui.disclosure(a, false);
      await ui.read(planSnapshot("T2", b, 3));
      ui.disclosure(b, false, a);
      await ui.toggle(); // a live command from another tab is not this view's Send
      ui.disclosure(b, true);
      await ui.toggle();
      ui.disclosure(b, false);
      const open = choice === "close and reopen";
      if (open) {
        await ui.toggle();
        ui.disclosure(b, true);
      }
      f.live = undefined;
      f.leaf = "final-leaf";
      f.count++;
      await ui.draw();
      ui.disclosure(b, open);
      await ui.read(planSnapshot("T2", b, 4));
      ui.disclosure(b, open);
      await ui.read(planSnapshot("T2", b, 4));
      ui.disclosure(b, open);
      ui.passive();
    } finally {
      await ui.close();
    }
  },
);

it.each(["historical branch", "hidden workspace"])(
  "returning from a %s: cached A and live T cannot turn the first fresh B into a publication",
  async (path) => {
    const a = proposal("Plan before leaving"),
      b = proposal("Published while away"),
      c = proposal("Published after return");
    const ui = mountedWorkspace();
    const live = { commandId: "T", epoch: a.epoch };
    f.live = live;
    try {
      await ui.read(planSnapshot("T", a, 1));
      ui.disclosure(a, false);
      f.pinned = path === "historical branch";
      await ui.draw("chat", !f.pinned);
      // No plan read completes while away. On return the independently read
      // latest chat is already live, but the title still shows cached A.
      f.pinned = false;
      await ui.draw();
      ui.disclosure(a, false);
      expect(ui.pass.requested).toBeGreaterThan(ui.pass.settled);
      await ui.draw(); // refresh in flight, same displayed A
      ui.disclosure(a, false);
      await ui.read(planSnapshot("T", b, 2));
      ui.disclosure(b, false, a);
      await ui.toggle();
      ui.disclosure(b, true, a);
      await ui.toggle();
      ui.disclosure(b, false);
      await ui.read(planSnapshot("T", c, 3));
      ui.disclosure(c, false, b);
      ui.passive();
    } finally {
      await ui.close();
    }
  },
);

// A prepare returns the ticket for its committed replacement, not a ticket
// looked up later (which could belong to an unrelated reconnect).
function workspaceViewer(ui: ReturnType<typeof mountedWorkspace>) {
  let allocation = new AbortController();
  const select = (epoch: string) => () => ui.connection.epoch === epoch;
  ui.props.readSelected = select(ui.connection.epoch);
  const commit = (status: "ready" | "connecting" | "stopped") => {
    const { signal } = allocation;
    const { epoch } = ui.connection;
    const ticket: ViewerTicket = {
      epoch,
      allocation: signal,
      current: () =>
        status === "ready" && ui.props.viewer === ticket && !signal.aborted,
      attached: (e) => e === epoch && !signal.aborted,
    };
    ui.props.viewer = ticket;
    ui.props.actionsReady = status === "ready";
    ui.props.modelAvailability =
      status === "ready" ? { ...ui.connection } : { status };
    ui.render();
    return ticket;
  };
  const reconnect = (epoch = ui.connection.epoch) => {
    allocation.abort();
    allocation = new AbortController();
    if (ui.connection.epoch !== epoch) ui.props.readSelected = select(epoch);
    ui.connection.epoch = epoch;
    ui.connection.attachmentVersion++;
    return commit("ready");
  };
  return { commit, reconnect };
}

function planReads(
  ui: ReturnType<typeof mountedWorkspace>,
  base: CadenceConversation,
) {
  f.pollPlan = true;
  let state = base;
  let gate: ReturnType<typeof deferred<void>> | undefined;
  const gets = vi
    .spyOn(ui.client, "workbenchRead")
    .mockImplementation(async (req) => {
      if (req.kind !== "cadence-conversation" || req.id !== base.id)
        throw Error("unexpected read");
      await gate?.promise;
      return { kind: "ok", value: { kind: req.kind, state } };
    });
  return {
    gets,
    hold() {
      gate = deferred<void>();
    },
    release(next: CadenceConversation) {
      state = next;
      gate?.resolve();
      gate = undefined;
    },
    async poll(next: CadenceConversation) {
      state = next;
      const before = gets.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(gets.mock.calls.length).toBeGreaterThan(before);
    },
  };
}

it.each([
  ["reply", "read entry", false],
  ["restored owner", "read entry", false],
  ["accepted command observation", "read entry", false],
  ["external reconnect", "read entry", false],
  ["reply", "skipped entry", false],
  ["reply", "skipped entry", true],
  ["external reconnect", "skipped entry", false],
  ["external reconnect", "skipped entry", true],
] as const)(
  "Send after a prepare handoff: %s, %s, existing proposal: %s",
  async (via, entry, hasOldPlan) => {
    const epoch = crypto.randomUUID();
    const a = hasOldPlan
      ? proposal("Saved agreement before Send", epoch)
      : null;
    const b = proposal("Published by the fast reply", epoch);
    const base = planSnapshot(crypto.randomUUID(), a, 6);
    const ui = mountedWorkspace(epoch);
    if (via === "restored owner") ui.connection.epoch = crypto.randomUUID();
    const { commit, reconnect } = workspaceViewer(ui);
    const commands = vi.spyOn(ui.client, "workbenchCommand");
    const reads = planReads(ui, base);
    const prepared = deferred<void>();
    const receipt = deferred<void>();
    const skipped = entry === "skipped entry";
    const prepare = vi.fn(async () => {
      f.syncingHead = skipped; // retained chat, no successful post-handoff read yet
      const next = reconnect(epoch);
      await prepared.promise; // wait for the replacement workspace to commit
      return next;
    });
    ui.props.prepareForSend = prepare;
    const changed = vi.fn(() => {
      commit("connecting");
    });
    ui.props.onChanged = changed;
    ui.command.mockImplementationOnce(async (cmd) => {
      await receipt.promise;
      if (via === "accepted command observation") throw new Error("reply lost");
      return {
        kind: "ok",
        value: { kind: "accepted", commandId: cmd.commandId },
      };
    });
    let current = base;
    vi.useFakeTimers();
    try {
      sessionStorage.setItem("cadence:draft:workspace:chat", discussionText);
      await act(async () => {
        commit(via === "restored owner" ? "stopped" : "ready");
      });
      const original = ui.props.viewer?.allocation;
      expect(reads.gets).toHaveBeenCalled();
      ui.disclosure(a, false);
      ui.passive();
      expect(prepare).not.toHaveBeenCalled();
      reads.hold();
      await ui.container.fire("submit", "form");
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(original?.aborted).toBe(true);
      const destination = ui.props.viewer;
      expect(destination?.current()).toBe(true);
      expect(destination?.allocation).not.toBe(original);
      expect(ui.command).not.toHaveBeenCalled();
      await act(async () => prepared.resolve());
      expect(ui.props.viewer).toBe(destination);
      expect(ui.command.mock.calls.map(([cmd]) => cmd)).toEqual([
        expect.objectContaining({
          kind: "cadence-send",
          conversationId: "chat",
          intent: "message",
          text: discussionText,
          revision: base.revision,
          head: f.leaf,
          model: expect.objectContaining({ epoch }),
        }),
      ]);
      const head = ui.command.mock.calls[0][0].commandId;
      const before = reads.gets.mock.calls.length;
      await act(async () => receipt.resolve());
      expect(changed).toHaveBeenCalledTimes(1);
      expect(ui.props.actionsReady).toBe(false);
      expect(reads.gets.mock.calls.length).toBeGreaterThan(before);
      await act(async () => {
        commit("ready");
      }); // readonly refresh, same allocation
      if (!skipped) {
        await act(async () =>
          reads.release(planSnapshot(head, null, base.revision + 1)),
        );
        ui.disclosure(null, false);
      }
      const external = via === "external reconnect";
      if (external && !skipped) {
        f.live = { commandId: head, epoch };
        f.commands = [head];
      } else {
        f.leaf = "already-settled";
        f.count++;
        // The exact receipt alone identifies the Send before B is read.
        f.commands = [];
      }
      f.syncingHead = false;
      await ui.draw();
      ui.disclosure(a, false);
      current = planSnapshot(head, b, base.revision + 2);
      if (external) {
        // Same epoch, even the same accepted T. The user's Send cannot
        // attribute the next allocation's first GET to a witnessed publish.
        if (!skipped) reads.hold();
        const beforeReconnect = reads.gets.mock.calls.length;
        await act(async () => {
          reconnect();
        });
        expect(destination?.allocation?.aborted).toBe(true);
        expect(reads.gets.mock.calls.length).toBeGreaterThan(beforeReconnect);
      }
      if (skipped || external) await act(async () => reads.release(current));
      else await reads.poll(current);
      if (via === "accepted command observation") {
        ui.disclosure(b, false);
        f.commands = [head];
        await ui.draw(); // the owner has now confirmed this exact local Send
      }
      ui.disclosure(b, !external, a ?? undefined);
      // Completion of the settled transcript and a duplicate GET neither hide
      // an open publication nor redisclose an external reconnect's baseline.
      if (skipped) {
        f.commands = [head]; // even the reconnect eventually observes this same T
        f.count++;
        await ui.draw();
        ui.disclosure(b, !external);
      }
      await reads.poll(structuredClone(current));
      ui.disclosure(b, !external);
      if (!external) {
        await ui.toggle();
        ui.disclosure(b, false);
        await reads.poll(structuredClone(current));
        ui.disclosure(b, false);
        await ui.toggle();
        ui.disclosure(b, true);
        // No live sample: the exact accepted turn can publish a second plan.
        const c = proposal("Second publication of the same turn", epoch);
        await reads.poll(planSnapshot(head, c, current.revision + 1));
        ui.disclosure(c, true, b);
        await ui.toggle();
        await reads.poll(planSnapshot(head, c, current.revision + 2));
        ui.disclosure(c, false);
      } else if (!skipped) {
        const c = proposal("Published after the external reconnect", epoch);
        await reads.poll(planSnapshot(head, c, current.revision + 1));
        ui.disclosure(c, false, b);
      }
      expect(commands.mock.calls.map(([cmd]) => cmd)).toEqual([
        expect.objectContaining({
          kind: "cadence-send",
          commandId: head,
          revision: base.revision,
        }),
      ]);
      expect(ui.command).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(ui.prepare).not.toHaveBeenCalled(); // no plan preparation
    } finally {
      prepared.resolve();
      receipt.resolve();
      reads.release(current);
      await ui.close();
      vi.useRealTimers();
    }

    // Same settled plan and chat, but a fresh tab has no witnessed Send.
    if (via === "external reconnect") return;
    const cold = mountedWorkspace();
    try {
      f.leaf = "already-settled";
      f.count = 2;
      await cold.read(current);
      cold.disclosure(b, false);
      cold.passive();
    } finally {
      await cold.close();
    }
  },
);

// Keep the exact success receipt and the poll which displays its proposal
// independently deliverable. Revalidation never changes the agreement text.
function validationReply(
  ui: ReturnType<typeof mountedWorkspace>,
  base: CadenceConversation,
) {
  const reply = deferred<void>();
  let next: (CadenceConversation & { proposal: Proposal }) | undefined;
  const command = vi
    .spyOn(ui.client, "workbenchCommand")
    .mockImplementation(
      async (cmd): ReturnType<ServiceClient["workbenchCommand"]> => {
        if (cmd.kind !== "cadence-revalidate" || !base.proposal)
          throw Error("unexpected command");
        const rebound = base.proposal.delivery && {
          ...base.proposal.delivery,
          target: {
            ...base.proposal.delivery.target,
            branch: "refs/heads/new-target",
          },
        };
        const digest = rebound ? "d".repeat(64) : base.proposal.digest;
        next = {
          ...base,
          revision: base.revision + 1,
          ...(base.designSubmission?.status === "ready"
            ? {
                designSubmission: {
                  ...base.designSubmission,
                  proposalId: cmd.commandId,
                  digest,
                },
              }
            : {}),
          proposal: {
            ...base.proposal,
            ...(rebound ? { delivery: rebound } : {}),
            digest,
            id: cmd.commandId,
            epoch: cmd.expected.epoch,
            model: cmd.expected,
            revalidatedFrom: base.proposal.id,
            observation: "c".repeat(64),
            display: {
              model: "fixture/fixture",
              branch: rebound?.target.branch ?? "main",
              baseCommit: "",
              runtime: "Revalidated runtime",
            },
          },
        };
        if (next.designSubmission?.status === "ready")
          delete next.designSubmission.grantExpiresAt;
        await reply.promise;
        return {
          kind: "ok",
          value: {
            kind: "cadence-revalidated",
            commandId: cmd.commandId,
            state: next,
          },
        };
      },
    );
  return {
    command,
    reply,
    result() {
      expect(command).toHaveBeenCalledTimes(1);
      if (!next) throw Error("missing revalidation");
      return next;
    },
  };
}

it("a refreshed legacy design agreement stays readable only from the title before and after further discussion", async () => {
  const p = proposal("Uncertified export agreement");
  const design = reviseDesign(
    newDesign(crypto.randomUUID(), { questions: designQuestionsFixture }),
    [],
    true,
  );
  for (const state of [
    { ...planSnapshot(crypto.randomUUID(), p, 2), design },
    {
      ...planSnapshot(crypto.randomUUID(), null, 3),
      design,
      retiredProposal: p,
    },
  ]) {
    const ui = mountedWorkspace(p.epoch);
    try {
      await ui.read(state);
      ui.disclosure(p, false);
      await ui.toggle();
      ui.disclosure(p, true);
      expect(
        ui.container.one(".plan-panel").querySelectorAll(".primary"),
      ).toHaveLength(0);
      ui.passive();
    } finally {
      await ui.close();
    }
  }
});

function certifiedDesignPlan(epoch: string = crypto.randomUUID()) {
  const p: Proposal = {
    ...proposal("Plan produced for this batch", epoch),
    delivery: {
      target: {
        repository: "/git/common",
        repositoryIdentity: "e".repeat(64),
        checkoutRoot: "/fixture",
        branch: "refs/heads/main",
      },
    },
  };
  p.plan.outcomes = [{ result: "Deliver the selected export", conditions: [] }];
  const head = crypto.randomUUID();
  const design = reviseDesign(
    newDesign(crypto.randomUUID(), { questions: designQuestionsFixture }),
    [],
    true,
  );
  const submission = {
    conversationId: "chat",
    commandId: head,
    designRevision: design.revision,
    designId: design.id,
    status: "ready" as const,
    leaf: "leaf",
    source: crypto.randomUUID(),
    sourceProposalId: p.id,
    fileSeal: "c".repeat(64),
    proposalId: p.id,
    digest: p.digest,
  };
  const ready = {
    ...planSnapshot(head, p, 4),
    design,
    designSubmission: submission,
  };
  return { p, head, design, submission, ready };
}

function planDecision(
  ui: ReturnType<typeof mountedWorkspace>,
  state: CadenceConversation,
  refused?: Promise<void>,
  code: "expired-grant" | "stale" = "expired-grant",
  prepareReply?: Promise<void>,
) {
  return vi
    .spyOn(ui.client, "workbenchCommand")
    .mockImplementation(async (cmd) => {
      if (cmd.kind === "cadence-prepare" && state.proposal) {
        await prepareReply;
        return {
          kind: "ok",
          value: {
            kind: "cadence-grant",
            commandId: cmd.commandId,
            grant: crypto.randomUUID(),
            proposal: state.proposal,
            revision: state.revision,
            expiresAt: Date.now() + 60_000,
          },
        };
      }
      if (cmd.kind === "cadence-approve") {
        if (refused) {
          await refused;
          return { kind: "error", error: publicError(code, "none") };
        }
        return {
          kind: "ok",
          value: { kind: "accepted", commandId: cmd.commandId },
        };
      }
      throw Error("unexpected command");
    });
}

it("folding a review never returns to or authorizes its plan; waiting and failure remain visible", async () => {
  const { p, ready, submission } = certifiedDesignPlan();
  const ui = mountedWorkspace(p.epoch);
  const card = () => ui.container.one(".design-card");
  const click = async (name: string) => {
    const found = card()
      .querySelectorAll("button")
      .filter(
        (b) => b.textContent === name || b.getAttribute("aria-label") === name,
      );
    expect(found, name).toHaveLength(1);
    await ui.container.fire("click", found[0]);
  };
  try {
    for (const status of ["waiting", "failed"] as const) {
      await ui.read({
        ...ready,
        proposal: null,
        designSubmission: { ...submission, status },
      });
      const message =
        status === "waiting"
          ? "Waiting for your plan"
          : "The plan request failed";
      expect(card().textContent).toContain(message);
      expect(card().textContent).toContain("Review choices");
      const role = status === "failed" ? "alert" : "status";
      expect(card().one("strong").getAttribute("role")).toBe(role);
      await click("Review choices");
      const notice = card()
        .one(".design-body")
        .children.find((node) => node.matches("p"));
      expect(notice?.getAttribute("role")).toBe(role);
      expect(notice?.textContent).toContain(message);
      await click("Back to plan status");
    }
    await ui.read(ready);
    await ui.toggle();
    ui.disclosure(p, true);
    await click("Review choices");
    await click("Next question");
    for (let i = 0; i < 2; i++) {
      await click("Collapse design choices");
      await ui.read(structuredClone(ready));
      expect(card().querySelectorAll(".workflow-plan")).toHaveLength(0);
      expect(card().one("header").textContent).toContain("Which motion?");
      await click("Expand design choices");
      expect(card().one("h3").textContent).toBe("Which motion?");
    }
    await click("Back to plan status");
    ui.disclosure(p, true);
    ui.passive();
  } finally {
    await ui.close();
  }
});

it("presents only the submitted turn's certified result inline; mismatched reads, navigation and recovery never dispatch", async () => {
  const { p, head, design, submission, ready } = certifiedDesignPlan();
  const ui = mountedWorkspace(p.epoch);
  const card = () => ui.container.one(".design-card");
  const inline = (expected: boolean) => {
    expect(card().querySelectorAll(".workflow-plan")).toHaveLength(
      expected ? 1 : 0,
    );
    expect(ui.container.querySelectorAll(".current-plan-panel")).toHaveLength(
      0,
    );
    expect(ui.container.one(".chat-messages").getAttribute("inert")).toBeNull();
  };
  try {
    f.live = { epoch: p.epoch, commandId: head };
    await ui.read({ ...planSnapshot(head, null, 3), design });
    await ui.read(ready); // Plan GET leads the completed chat read: do not open the drawer.
    inline(false);
    f.live = undefined;
    await ui.draw();
    inline(false);
    await ui.toggle();
    inline(true);
    await ui.read(structuredClone(ready));
    inline(true);
    for (const delta of [
      { designSubmission: undefined }, // legacy/inherited plan beside submitted choices
      { designSubmission: { ...submission, source: undefined } }, // a leaf alone is not a file binding
      { design: { ...design, revision: design.revision + 1 } },
      { head: crypto.randomUUID() },
      { proposal: { ...p, id: crypto.randomUUID() } },
      { proposal: { ...p, digest: "f".repeat(64) } },
      { designSubmission: { ...submission, leaf: "other-leaf" } },
    ]) {
      await ui.read({ ...ready, ...delta });
      inline(false);
    }
    for (const [status, message] of [
      ["unknown", "outcome is unknown"],
      ["failed", "request failed"],
      ["canceled", "request was stopped"],
      ["no-plan", "did not produce a plan"],
    ] as const) {
      await ui.read({
        ...ready,
        proposal: null,
        designSubmission: { ...submission, status },
      });
      inline(false);
      expect(card().textContent).toContain(message);
    }
    for (const retiredHead of [head, crypto.randomUUID()]) {
      // Owner projection after a terminal append, then after a discussion
      // that did not publish a replacement: no active proposal in either.
      await ui.read({
        ...planSnapshot(retiredHead, null, 5),
        design,
        retiredProposal: p,
      });
      inline(false);
      await ui.toggle();
      ui.disclosure(p, true);
      const panel = ui.container.one(".plan-panel");
      expect(panel.textContent).toContain(
        "Previous design agreement. Read-only in this context.",
      );
      expect(panel.querySelectorAll(".primary")).toHaveLength(0);
      await ui.toggle();
      ui.passive();
    }
    f.pinned = true;
    await ui.read(ready);
    inline(false);
    await ui.toggle(); // historical read is still available, without a decision
    await ui.container.fire("click", ".plan-technical");
    expect(ui.container.one(".plan-panel").textContent).toContain(
      readableWorkflowPlan(p.plan),
    );
    expect(
      ui.container.one(".plan-panel").querySelectorAll(".primary"),
    ).toHaveLength(0);
    f.pinned = false;
    await ui.draw("another");
    expect(ui.container.querySelectorAll(".workflow-plan")).toHaveLength(0);
    await ui.draw(); // cold read of an exact result is presentation only
    inline(false);
    await ui.toggle();
    inline(true);
    ui.passive();
    // A grant may expire after a valid prepare. The refused click is not a
    // license to retry; the next action on the same card is validation only.
    f.catalog = p.model;
    await ui.draw();
    expect(card().one(".primary").textContent).toBe("Start implementation");
    const expired = planDecision(ui, ready, Promise.resolve());
    await ui.container.fire("click", card().one(".primary"));
    expect(card().one(".primary").textContent).toBe("Validate plan again");
    expect(expired.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-prepare",
      "cadence-approve",
    ]);
    expired.mockRestore();
    const validation = validationReply(ui, ready);
    await ui.container.fire("click", card().one(".primary"));
    const next = validation.result();
    f.catalog = next.proposal.model;
    await act(async () => validation.reply.resolve());
    await ui.read(next);
    inline(true);
    expect(card().one(".primary").textContent).toBe("Start implementation");
    expect(card().textContent).toContain("Nothing was approved");
    expect(card().one(".plan-scope").textContent).toContain("new-target");
    expect(next.proposal.digest).not.toBe(p.digest);
    expect(validation.command.mock.calls.map(([c]) => c.kind)).toEqual([
      "cadence-revalidate",
    ]);
    ui.passive();
  } finally {
    f.catalog = undefined;
    await ui.close();
  }
});

it.each([
  "remount",
  "switch and return",
  "refusal after return",
  "new proposal",
])(
  "a refused design grant requires validation of that proposal only: %s",
  async (path) => {
    const { p, ready } = certifiedDesignPlan();
    const ui = mountedWorkspace(p.epoch);
    const settle = deferred<void>();
    const refusal = planDecision(ui, ready, settle.promise);
    const action = () => ui.container.one(".design-card").one(".primary");
    const click = () => ui.container.fire("click", action());
    f.catalog = p.model;
    try {
      await ui.read(ready);
      await ui.toggle();
      expect(action().textContent).toBe("Start implementation");
      await click();
      if (path === "refusal after return") {
        // The new reader can observe that the attempted run is absent before
        // the old workspace receives the definite reason for refusal.
        vi.spyOn(ui.client, "workbenchRead").mockImplementation(async (req) =>
          req.kind === "cadence-conversation"
            ? {
                kind: "ok",
                value: { kind: "cadence-conversation", state: ready },
              }
            : { kind: "error", error: publicError("unavailable", "none") },
        );
        await ui.draw("other");
        await ui.read(ready);
        await ui.toggle();
      }
      await act(async () => settle.resolve());
      expect(action().textContent).toBe("Validate plan again");
      if (path === "remount") {
        await ui.remount();
        await ui.toggle();
      }
      if (path === "switch and return") {
        await ui.draw("other");
        await ui.read(structuredClone(ready));
        await ui.toggle();
      }
      expect(refusal.mock.calls.map(([c]) => c.kind)).toEqual([
        "cadence-prepare",
        "cadence-approve",
      ]);
      refusal.mockRestore();
      let target: CadenceConversation;
      if (path === "new proposal") {
        target = certifiedDesignPlan(p.epoch).ready;
        await ui.read(target);
        await ui.toggle();
        expect(action().textContent).toBe("Start implementation");
      } else {
        expect(action().textContent).toBe("Validate plan again");
        expect(action().getAttribute("disabled")).toBeNull();
        const validation = validationReply(ui, ready);
        await click();
        const rebound = validation.result();
        f.catalog = rebound.proposal.model;
        await act(async () => validation.reply.resolve());
        await ui.read(rebound);
        expect(ui.container.one(".plan-scope").textContent).toContain(
          "new-target",
        );
        expect(action().textContent).toBe("Start implementation");
        expect(validation.command.mock.calls.map(([c]) => c.kind)).toEqual([
          "cadence-revalidate",
        ]);
        validation.command.mockRestore();
        target = rebound;
      }
      ui.passive();
      const approval = planDecision(ui, target);
      await click();
      expect(approval.mock.calls.map(([c]) => c)).toEqual(
        ["cadence-prepare", "cadence-approve"].map((kind) =>
          expect.objectContaining({
            kind,
            conversationId: target.id,
            revision: target.revision,
            proposalId: target.proposal?.id,
            digest: target.proposal?.digest,
          }),
        ),
      );
    } finally {
      settle.resolve();
      f.catalog = undefined;
      await ui.close();
    }
  },
);

it("a cold page with a full session store must revalidate a refused design before a new confirmation", async () => {
  const { p, ready } = certifiedDesignPlan();
  const storage = new Map<string, string>();
  vi.spyOn(storage, "set").mockImplementation(() => {
    throw new DOMException("Session storage is full", "QuotaExceededError");
  });
  const expired = {
    ...ready,
    designSubmission: { ...ready.designSubmission, grantExpiresAt: 0 },
  };
  const ui = mountedWorkspace(p.epoch, storage);
  const settle = deferred<void>();
  f.catalog = p.model;
  try {
    await ui.read(ready);
    await ui.toggle();
    const refusal = planDecision(ui, ready, settle.promise);
    const start = ui.container.one(".design-card").one(".primary");
    expect(start.textContent).toBe("Start implementation");
    await ui.container.fire("click", start);
    expect(refusal.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-prepare",
      "cadence-approve",
    ]);
    expect(storage.size).toBe(0);
    await ui.draw("other");
    // This new reader observes the invalid binding before the old click
    // receives its refusal. Neither event dispatches another command.
    await ui.read(expired);
    await ui.toggle();
    expect(ui.container.one(".design-card").one(".primary").textContent).toBe(
      "Validate plan again",
    );
    await act(async () => settle.resolve());
    expect(refusal).toHaveBeenCalledTimes(2);
    expect(ui.container.one(".design-card").one(".primary").textContent).toBe(
      "Validate plan again",
    );
  } finally {
    settle.resolve();
    await ui.close();
  }

  // New module instance, document, window, React root and hook state. Only
  // owner state and the tab's successfully stored bytes cross the reload.
  vi.resetModules();
  const coldModule = await import(
    "../../web/src/components/workspace/ChatWorkspace"
  );
  const cold = mountedWorkspace(p.epoch, storage, coldModule.ChatWorkspace);
  const action = () => cold.container.one(".design-card").one(".primary");
  try {
    await cold.read(structuredClone(expired));
    await cold.toggle();
    expect(action().textContent).toBe("Validate plan again");
    cold.passive();
    const validation = validationReply(cold, expired);
    await cold.container.fire("click", action());
    const next = validation.result();
    f.catalog = next.proposal.model;
    await act(async () => validation.reply.resolve());
    await cold.read(next);
    expect(validation.command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-revalidate",
    ]);
    validation.command.mockRestore();
    expect(cold.container.one(".plan-scope").textContent).toContain(
      "new-target",
    );
    expect(action().textContent).toBe("Start implementation");
    const approval = planDecision(cold, next);
    await cold.container.fire("click", action());
    expect(approval.mock.calls.map(([cmd]) => cmd)).toEqual(
      ["cadence-prepare", "cadence-approve"].map((kind) =>
        expect.objectContaining({
          kind,
          proposalId: next.proposal.id,
          digest: next.proposal.digest,
          revision: next.revision,
        }),
      ),
    );
  } finally {
    f.catalog = undefined;
    await cold.close();
  }
});

it("starts the displayed design once when storage is full before the first click", async () => {
  const { p, ready } = certifiedDesignPlan();
  const ui = mountedWorkspace(p.epoch);
  f.catalog = p.model;
  try {
    await ui.read(ready);
    await ui.toggle();
    vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const card = ui.container.one(".design-card");
    expect(card.textContent).toContain(p.plan.goal);
    expect(card.textContent).not.toContain(readableWorkflowPlan(p.plan));
    expect(card.one(".primary").textContent).toBe("Start implementation");
    ui.passive();
    const grant = deferred<void>();
    const approval = planDecision(
      ui,
      ready,
      undefined,
      undefined,
      grant.promise,
    );
    await ui.container.fire("click", card.one(".primary"));
    expect(approval.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-prepare",
    ]);
    // The owner can publish this prepare's deadline before the grant reply.
    await ui.read({
      ...ready,
      designSubmission: {
        ...ready.designSubmission,
        grantExpiresAt: Date.now() + 60_000,
      },
    });
    await act(async () => grant.resolve());
    expect(approval.mock.calls.map(([cmd]) => cmd)).toEqual(
      ["cadence-prepare", "cadence-approve"].map((kind) =>
        expect.objectContaining({
          kind,
          conversationId: ready.id,
          proposalId: p.id,
          digest: p.digest,
          revision: ready.revision,
        }),
      ),
    );
    const result = await approval.mock.results[0].value;
    if (result.kind !== "ok" || result.value.kind !== "cadence-grant")
      throw Error("fixture grant");
    expect(approval.mock.calls[1][0]).toMatchObject({
      grant: result.value.grant,
    });
  } finally {
    f.catalog = undefined;
    await ui.close();
  }
});

it("a new ordinary agreement beside retained research starts only from its own panel", async () => {
  const p = proposal("An unrelated goal");
  const retainedDesign = reviseDesign(
    newDesign(
      crypto.randomUUID(),
      { questions: designQuestionsFixture },
      undefined,
      Date.now(),
      [crypto.randomUUID()],
    ),
    [],
    true,
  );
  const current = {
    ...planSnapshot(crypto.randomUUID(), p, 4),
    retainedDesign,
  };
  const ui = mountedWorkspace(p.epoch);
  f.catalog = p.model;
  try {
    await ui.read(current);
    await ui.toggle();
    ui.disclosure(p, true);
    const button = ui.container.one(".plan-panel").one(".primary");
    expect(button.textContent).toBe("Start implementation");
    ui.passive();
    const issued = planDecision(ui, current);
    await ui.container.fire("click", button);
    expect(issued.mock.calls.map(([cmd]) => cmd)).toEqual(
      ["cadence-prepare", "cadence-approve"].map((kind) =>
        expect.objectContaining({
          kind,
          proposalId: p.id,
          revision: current.revision,
          digest: p.digest,
        }),
      ),
    );
  } finally {
    f.catalog = undefined;
    await ui.close();
  }
});

it("reopening an ordinary plan after stale approval uses fresh consent on the new discussion revision", async () => {
  const p = proposal("Ordinary plan");
  const old = planSnapshot(crypto.randomUUID(), p, 2);
  const current = planSnapshot(crypto.randomUUID(), p, 3);
  const ui = mountedWorkspace(p.epoch);
  const settle = deferred<void>();
  const action = () => ui.container.one(".plan-panel").one(".primary");
  f.catalog = p.model;
  try {
    await ui.read(old);
    await ui.toggle();
    const refusal = planDecision(ui, old, settle.promise, "stale");
    await ui.container.fire("click", action());
    const rejected = refusal.mock.calls.map(([cmd]) => cmd);
    expect(rejected).toEqual(
      ["cadence-prepare", "cadence-approve"].map((kind) =>
        expect.objectContaining({ kind, revision: old.revision }),
      ),
    );
    await act(async () => settle.resolve());
    expect(action().textContent).toBe("Validate plan again");
    refusal.mockRestore();
    f.leaf = "newer-discussion";
    await ui.read(current);
    await ui.remount();
    ui.disclosure(p, false);
    await ui.toggle();
    expect(action().textContent).toBe("Start implementation");
    ui.passive();
    const fresh = planDecision(ui, current);
    await ui.container.fire("click", action());
    const issued = fresh.mock.calls.map(([cmd]) => cmd);
    expect(issued).toEqual(
      ["cadence-prepare", "cadence-approve"].map((kind) =>
        expect.objectContaining({
          kind,
          revision: current.revision,
          proposalId: p.id,
          digest: p.digest,
        }),
      ),
    );
    if (
      rejected[1].kind !== "cadence-approve" ||
      issued[1].kind !== "cadence-approve"
    )
      throw Error("missing approval");
    expect(issued[1].grant).not.toBe(rejected[1].grant);
    expect(issued[1].commandId).not.toBe(rejected[1].commandId);
  } finally {
    settle.resolve();
    f.catalog = undefined;
    await ui.close();
  }
});

it.each([false, true])(
  "explicit restore replaces the owner and reader; user closed A during prepare: %s",
  async (closed) => {
    const restored = crypto.randomUUID();
    const a = proposal("Saved agreement", crypto.randomUUID());
    const base = planSnapshot(crypto.randomUUID(), a, 4);
    const ui = mountedWorkspace(restored); // model catalog served by the restored owner
    ui.connection.epoch = a.epoch;
    const viewer = workspaceViewer(ui);
    const reads = planReads(ui, base);
    const validation = validationReply(ui, base);
    const prepared = deferred<ViewerTicket>();
    const prepare = vi.fn(() => prepared.promise);
    ui.props.prepareForPlan = prepare;
    vi.useFakeTimers();
    try {
      await act(async () => {
        viewer.commit("stopped");
      });
      const original = ui.props.viewer;
      const selected = ui.props.readSelected;
      const version = ui.connection.attachmentVersion;
      ui.disclosure(a, false);
      await ui.toggle();
      ui.disclosure(a, true);
      ui.passive();
      expect(prepare).not.toHaveBeenCalled();
      expect(validation.command).not.toHaveBeenCalled();
      const restore = ui.container.one(".workflow-plan").one(".primary");
      expect(restore.textContent).toBe("Restore execution and validate plan");
      expect(restore.getAttribute("disabled")).toBeNull();
      reads.hold();
      await ui.container.fire("click", restore);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(validation.command).not.toHaveBeenCalled();
      if (closed) {
        ui.disclosure(a, true);
        await ui.toggle(); // actual close, not a reset caused by switching readers
        ui.disclosure(a, false);
      }
      const before = reads.gets.mock.calls.length;
      let ticket!: ViewerTicket;
      await act(async () => {
        ticket = viewer.reconnect(restored);
      });
      expect(original?.allocation?.aborted).toBe(true);
      expect(ticket.allocation).not.toBe(original?.allocation);
      expect(ui.connection.attachmentVersion).toBe(version + 1);
      expect(selected?.()).toBe(false);
      expect(ui.props.readSelected?.()).toBe(true);
      expect(reads.gets.mock.calls.length).toBeGreaterThan(before);
      expect(ticket.current()).toBe(true);
      expect(validation.command).not.toHaveBeenCalled();
      await act(async () => prepared.resolve(ticket));
      const next = validation.result();
      expect(next.proposal.id).not.toBe(a.id);
      expect(validation.command.mock.calls.map(([cmd]) => cmd)).toEqual([
        expect.objectContaining({
          kind: "cadence-revalidate",
          commandId: next.proposal.id,
          proposalId: a.id,
          digest: a.digest,
          revision: base.revision,
          conversationId: base.id,
          head: f.leaf,
          expected: expect.objectContaining({ epoch: restored }),
        }),
      ]);
      f.catalog = next.proposal.model;
      await act(async () => validation.reply.resolve());
      await act(async () => reads.release(next));
      ui.disclosure(next.proposal, !closed);
      await reads.poll(structuredClone(next));
      ui.disclosure(next.proposal, !closed);
      if (closed) await ui.toggle(); // inspect B only after proving it stayed closed
      ui.disclosure(next.proposal, true);
      const card = ui.container.one(".workflow-plan");
      await ui.container.fire("click", card.one(".plan-technical"));
      const contexts = card.querySelectorAll(".plan-binding");
      expect(contexts).toHaveLength(2);
      expect(contexts[0].textContent).toContain(`"revalidatedFrom": "${a.id}"`);
      expect(contexts[0].textContent).toContain("Revalidated runtime");
      expect(contexts[0].textContent).toContain(restored);
      expect(contexts[1].textContent).toContain(`"id": "${a.id}"`);
      expect(card.one(".primary").textContent).toBe("Start implementation");
      expect(validation.command).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      ui.passive(); // no Send preparation or other command on the transport
    } finally {
      validation.reply.resolve();
      reads.release(base);
      f.catalog = undefined;
      await ui.close();
      vi.useRealTimers();
    }
  },
);

it.each([false, true])(
  "an explicit revalidation of the manually opened cached plan need not await the passive baseline (closed: %s)",
  async (closed) => {
    const a = proposal("Manual before fresh GET");
    const base = planSnapshot("turn", a, 4);
    const ui = mountedWorkspace(crypto.randomUUID());
    const validation = validationReply(ui, base);
    try {
      await ui.read(base);
      await ui.draw("chat", true);
      await ui.draw();
      expect(ui.pass.requested).toBeGreaterThan(ui.pass.settled);
      await ui.toggle();
      ui.disclosure(a, true);
      await ui.container.fire(
        "click",
        ui.container.one(".workflow-plan").one(".primary"),
      );
      const next = validation.result();
      if (closed) await ui.toggle();
      await act(async () => validation.reply.resolve());
      await ui.read(next);
      ui.disclosure(next.proposal, !closed);
      expect(ui.prepare).not.toHaveBeenCalled();
      expect(validation.command).toHaveBeenCalledTimes(1);
    } finally {
      validation.reply.resolve();
      await ui.close();
    }
  },
);

it.each(["leave untouched", "open then close"])(
  "poll sees the revalidated plan before the reply: %s",
  async (choice) => {
    const p = proposal("Saved agreement");
    const base = planSnapshot(crypto.randomUUID(), p, 1);
    const ui = mountedWorkspace(crypto.randomUUID());
    const validation = validationReply(ui, base);
    const { command, reply } = validation;
    try {
      await ui.read(base);
      ui.disclosure(p, false);
      await ui.toggle();
      ui.disclosure(p, true);
      const originalCard = ui.container.one(".workflow-plan");
      const validate = originalCard.one(".primary");
      expect(validate.textContent).toBe("Validate plan again");
      expect(validate.getAttribute("disabled")).toBeNull();
      await ui.container.fire("click", validate);
      const next = validation.result();
      await ui.read(next);
      ui.disclosure(next.proposal, true);
      expect(ui.container.one(".workflow-plan")).toBe(originalCard);
      const closed = choice === "open then close";
      if (closed) {
        await ui.toggle();
        ui.disclosure(next.proposal, false);
      }
      await act(async () => reply.resolve());
      ui.disclosure(next.proposal, !closed);
      await ui.read(structuredClone(next));
      ui.disclosure(next.proposal, !closed);
      if (closed) {
        await ui.toggle();
        ui.disclosure(next.proposal, true);
      }
      expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
        expect.objectContaining({
          kind: "cadence-revalidate",
          commandId: next.proposal.id,
          conversationId: base.id,
          revision: base.revision,
          proposalId: p.id,
          digest: p.digest,
        }),
      ]);
      expect(ui.prepare).not.toHaveBeenCalled();
    } finally {
      reply.resolve();
      await ui.close();
    }
  },
);

it.each(["refused while away", "refused after return", "uncertain while away"])(
  "detached ordinary Send: %s never locks a refused draft or replays a command",
  async (order) => {
    const ui = mountedWorkspace();
    const draftKey = "cadence:draft:workspace:chat";
    const reply =
      deferred<Awaited<ReturnType<ServiceClient["workbenchCommand"]>>>();
    const command = vi
      .spyOn(ui.client, "workbenchCommand")
      .mockReturnValueOnce(reply.promise);
    const state = { ...planSnapshot(null, null, 0), enabled: false };
    try {
      sessionStorage.setItem(draftKey, "original draft");
      sessionStorage.setItem("cadence:draft:workspace:other", "other draft");
      await ui.read(state);
      await ui.container.fire("submit", "form");
      expect(command).toHaveBeenCalledTimes(1);
      const id = command.mock.calls[0][0].commandId;
      expect(sessionStorage.getItem(`${draftKey}:pending`)).toBe(id);
      await ui.read({ ...state, id: "other" });
      if (order === "refused after return") await ui.read(state);
      const unknown = order === "uncertain while away";
      await act(async () =>
        reply.resolve({
          kind: "error",
          error: publicError("conflict", unknown ? "uncertain" : "none"),
        }),
      );
      if (order !== "refused after return") {
        expect(ui.container.textContent).not.toContain("Refresh");
        expect(sessionStorage.getItem("cadence:draft:workspace:other")).toBe(
          "other draft",
        );
        await ui.read(state);
      }
      expect(sessionStorage.getItem(`${draftKey}:pending`)).toBe(
        unknown ? id : null,
      );
      expect(sessionStorage.getItem(draftKey)).toBe("original draft");
      const input = ui.container.one("textarea");
      expect(
        input.getAttribute("readonly") !== null ||
          input.getAttribute("disabled") !== null,
      ).toBe(unknown);
      if (unknown) expect(ui.container.textContent).toContain("Refresh");
      else {
        expect(ui.container.textContent).not.toContain("Refresh");
        expect(currentToasts().at(-1)?.text).toContain(
          "The message was not accepted (conflict)",
        );
      }
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      await ui.close();
    }
  },
);

function buttonIn(tree: ReactNode, label: string) {
  const button = descendant<{
    children?: ReactNode;
    "aria-label"?: string;
    title?: string;
    onClick(): void;
    disabled?: boolean;
  }>(
    tree,
    (e) =>
      e.type === "button" &&
      (e.props["aria-label"] === label ||
        e.props.title === label ||
        Children.toArray(e.props.children).includes(label)),
  );
  return button && !button.disabled ? button.onClick : undefined;
}

it.each(["reference", "cold draft", "replacement plan", "mode exit"])(
  "%s: local insertions preserve current discussion, never confer approval or re-author older text",
  async (path) => {
    const old = path === "replacement plan" || path === "mode exit";
    const a = proposal("First agreement");
    f.empty = !old;
    f.state = {
      id: "chat",
      revision: 1,
      enabled: old,
      head: old ? "turn-1" : null,
      runs: [],
      proposal: old ? a : null,
    };
    f.catalog = a.model;
    const { client, command, prepare } = discussionFixture(a.model);
    const root = recoveryRoot();
    let tree!: ReturnType<typeof ChatWorkspace>,
      field!: ReturnType<typeof useField>;
    function Probe({ reference }: { reference?: string }) {
      tree = usePhraseWorkspace(client, prepare, prepare, reference);
      field = useField(composer(tree));
      return null;
    }
    const draw = (reference?: string) =>
      act(async () => root.render(<Probe reference={reference} />));
    try {
      if (path === "cold draft")
        sessionStorage.setItem("cadence:draft:workspace:chat", phrase);
      await draw();
      if (old) await act(async () => togglePlan(tree));
      if (path !== "cold draft")
        await act(async () => field.change(phrase, "insertText", phrase));
      if (old) {
        const b =
          path === "replacement plan"
            ? proposal("Replacement agreement")
            : null;
        f.state = { ...f.state, enabled: !!b, proposal: b, revision: 2 };
        await draw();
        if (b) await act(async () => togglePlan(tree));
      }
      expect(composer(tree).draft).toBe(phrase);
      await draw("fixture.txt");
      expect(composer(tree).draft).toBe(`${phrase}\n@fixture.txt`);
      await act(async () => field.change(phrase, "deleteContentBackward"));
      expect(composer(tree).draft).toBe(phrase);
      expect(command).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      await act(async () => field.key("Enter"));
      if (path === "reference") {
        expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
          expect.objectContaining({
            kind: "send",
            text: phrase,
            conversationId: "chat",
          }),
        ]);
      } else {
        expect(command).not.toHaveBeenCalled();
        expect(prepare).not.toHaveBeenCalled();
        expect(currentToasts().at(-1)?.text).toContain(
          path === "replacement plan"
            ? "Use Start implementation on the plan card"
            : "No plan is awaiting approval.",
        );
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      f.catalog = undefined;
      f.empty = false;
    }
  },
);

it.each([
  "send",
  "steer",
  "queue",
  "changed turn",
  "changed epoch",
  "occupied",
  "unmatched receipt",
  "failed",
  "canceled",
  "append to draft",
  "append to previous turn draft",
])(
  "%s: explicit message recovery dispatches only the chosen discussion action",
  async (path) => {
    f.state = {
      id: "chat",
      head: "turn-1",
      enabled: false,
      revision: 1,
      runs: [],
      proposal: null,
    };
    const live = { commandId: crypto.randomUUID(), epoch: crypto.randomUUID() };
    f.live = path === "send" ? undefined : live;
    const { client, command, prepare } = discussionFixture(proposal("").model);
    const preparePlan = vi.fn(async () => {});
    const root = recoveryRoot();
    let field!: ReturnType<typeof useField>,
      editor!: ChatComposerProps,
      recall: (() => void) | undefined,
      restore: (() => void) | undefined;
    function Probe() {
      const tree = usePhraseWorkspace(client, prepare, preparePlan);
      editor = composer(tree);
      field = useField(editor);
      const waiting = descendant<Parameters<typeof WaitingMessages>[0]>(
        tree,
        (e) => e.type === WaitingMessages,
      );
      if (!waiting) throw Error("missing waiting list");
      const list = WaitingMessages(waiting);
      recall = buttonIn(list, "Withdraw and put back in the message box");
      restore = buttonIn(list, "Put back in the message box");
      return null;
    }
    const draw = () => act(async () => root.render(<Probe />));
    const target = {
      conversationId: "chat",
      turnId: live.commandId,
      epoch: live.epoch,
    };
    const submit = (alt = false) => act(async () => field.key("Enter", alt));
    try {
      await draw();
      await act(async () => field.change(phrase, "insertText", phrase));
      await submit(path !== "send");
      const first = command.mock.calls[0][0];
      expect(command).toHaveBeenCalledTimes(1);
      expect(editor.draft).toBe("");
      if (path === "send") {
        expect(first).toMatchObject({
          kind: "send",
          conversationId: "chat",
          text: phrase,
        });
        await act(async () => field.key("ArrowUp"));
        expect(editor.draft).toBe(phrase);
        expect(command).toHaveBeenCalledTimes(1);
        await submit();
        expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
          first,
          { ...first, commandId: expect.any(String) },
        ]);
        expect(command.mock.calls[1][0].commandId).not.toBe(first.commandId);
        return;
      }
      expect(first).toEqual({
        kind: "conversation-input",
        commandId: expect.any(String),
        ...target,
        mode: "queue",
        text: phrase,
      });
      f.pending = [{ commandId: first.commandId, mode: "queue", text: phrase }];
      await draw();
      if (
        path === "failed" ||
        path === "canceled" ||
        path.startsWith("append to")
      ) {
        if (path === "append to previous turn draft")
          await act(async () => field.change(discussionText));
        f.live = undefined;
        f.pending = [];
        f.undelivered = [
          {
            commandId: first.commandId,
            status: path === "canceled" ? path : "failed",
            text: phrase,
            notice: "Not delivered.",
          },
        ];
        await draw();
        if (path === "append to draft")
          await act(async () => field.change(discussionText));
        if (!restore) throw Error("missing undelivered action");
        await act(async () => restore?.());
        expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([first]);
        if (path.startsWith("append to")) {
          expect(editor.draft).toBe(`${discussionText}\n${phrase}`);
          await act(async () => field.change(phrase, "deleteContentBackward"));
        }
        expect(editor.draft).toBe(phrase);
        expect(command).toHaveBeenCalledTimes(1);
        await submit();
        if (path === "append to previous turn draft") {
          expect(currentToasts().at(-1)?.text).toBe(
            "No plan is awaiting approval.",
          );
          expect(command).toHaveBeenCalledTimes(1);
        } else {
          expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
            first,
            expect.objectContaining({
              kind: "send",
              conversationId: "chat",
              head: "leaf",
              text: phrase,
            }),
          ]);
        }
        return;
      }
      let release!: () => void;
      command.mockImplementationOnce(async (c) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          kind: "ok",
          value: {
            kind: "accepted",
            commandId:
              path === "unmatched receipt" ? crypto.randomUUID() : c.commandId,
          },
        };
      });
      if (!recall) throw Error("missing recall button");
      await act(async () => recall?.());
      const cancel = {
        kind: "conversation-input-cancel",
        commandId: expect.any(String),
        ...target,
        inputId: first.commandId,
      };
      expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([first, cancel]);
      expect(editor.draft).toBe(""); // no restoration before the exact receipt
      if (path === "changed turn")
        f.live = { ...live, commandId: crypto.randomUUID() };
      if (path === "changed epoch")
        f.live = { ...live, epoch: crypto.randomUUID() };
      if (path === "occupied") await act(async () => editor.onDraft(" "));
      f.pending = [];
      await draw();
      await act(async () => release());
      expect(command).toHaveBeenCalledTimes(2);
      if (path === "occupied" || path === "unmatched receipt") {
        expect(editor.draft).toBe(path === "occupied" ? " " : "");
        return;
      }
      expect(editor.draft).toBe(phrase);
      if (path === "changed turn" || path === "changed epoch") {
        expect(editor.input?.enabled).toBe(true);
        await submit(path === "changed epoch");
        expect(currentToasts().at(-1)?.text).toBe(
          "No plan is awaiting approval.",
        );
        expect(command).toHaveBeenCalledTimes(2);
        return;
      }
      await submit(path === "queue");
      expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
        first,
        cancel,
        {
          kind: "conversation-input",
          commandId: expect.any(String),
          ...target,
          mode: path,
          text: phrase,
        },
      ]);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      f.live = undefined;
      f.pending = [];
      f.undelivered = [];
      expect(preparePlan).not.toHaveBeenCalled();
    }
  },
);

it.each([
  "edit",
  "clipped edit",
  "superseded preview",
  "cancel edit",
  "cancel edit with image",
  "cancel unknown draft",
  "cancel cold edit",
])(
  "%s: historical message recovery changes the draft, not the command stream",
  async (path) => {
    f.state = {
      id: "chat",
      head: "turn-1",
      enabled: false,
      revision: 1,
      runs: [],
      proposal: null,
    };
    const cancel = path.startsWith("cancel"),
      cold = path === "cancel cold edit",
      unknown = path === "cancel unknown draft",
      withImage = path === "cancel edit with image" || cold;
    const clipped = path === "clipped edit" || path === "superseded preview";
    const preview = clipped
      ? "按计划"
      : cancel && !cold && !unknown
        ? discussionText
        : phrase;
    let resolve!: (result: { text: string; args: string }) => void;
    const detail = vi.fn(
      () =>
        new Promise<{ text: string; args: string }>((done) => {
          resolve = done;
        }),
    );
    f.turns = [
      {
        ordinal: 0,
        header: {
          id: "message",
          status: "completed",
          steps: 1,
          stable: 1,
          notice: "",
          at: 1,
          entry: "leaf",
          parent: "parent",
          omitted: { thinking: false, media: false, other: false },
        },
        steps: [
          {
            id: "user",
            role: "user",
            text: preview,
            clipped,
            name: "",
            target: "",
            error: false,
            parts: 1,
          },
        ],
        detail,
      },
    ];
    const { client, command, prepare } = discussionFixture(proposal("").model);
    const preparePlan = vi.fn(async () => {});
    const file = new File(["fixture"], "draft.png", { type: "image/png" });
    const root = recoveryRoot();
    let field!: ReturnType<typeof useField>,
      editor!: ChatComposerProps,
      edit: (() => void) | undefined;
    function Probe() {
      const tree = usePhraseWorkspace(client, prepare, preparePlan);
      editor = composer(tree);
      field = useField(editor);
      const row = descendant<ComponentProps<typeof ChatTurnView>>(
        tree,
        (e) => e.type === ChatTurnView,
      );
      if (!row) throw Error("missing historical turn");
      const body = (
        ChatTurnView as unknown as { type(props: typeof row): ReactNode }
      ).type(row);
      const action = descendant<ComponentProps<typeof MessageAction>>(
        body,
        (e) => e.type === MessageAction && e.props.label === "Edit and resend",
      );
      edit = action && buttonIn(MessageAction(action), "Edit and resend");
      return null;
    }
    const draw = (key: number) =>
      act(async () => root.render(<Probe key={key} />));
    try {
      if (unknown)
        sessionStorage.setItem("cadence:draft:workspace:chat", phrase);
      await draw(0);
      if (cancel && !unknown)
        await act(async () => field.change(phrase, "insertText", phrase));
      if (withImage) await act(async () => editor.onAddImages([file]));
      if (cancel) expect(editor.draft).toBe(phrase);
      if (!edit) throw Error("missing Edit and resend action");
      await act(async () => edit?.());
      expect(editor.draft).toBe(preview);
      expect(editor.images).toEqual([]);
      if (clipped) {
        expect(detail).toHaveBeenCalledTimes(1);
        if (path === "superseded preview") {
          // Even an identical user replacement is no longer the loaded preview.
          await act(async () => field.change(preview, "insertText", preview));
        }
        await act(async () => resolve({ text: phrase, args: "" }));
      }
      if (cancel) {
        if (cold) await draw(1); // same persisted anchor and text, no in-memory source
        const restore = buttonIn(
          editor.anchor,
          "Cancel and restore the draft that was here",
        );
        if (!restore) throw Error("missing Cancel edit action");
        await act(async () => restore());
        expect(editor.images).toEqual(withImage && !cold ? [file] : []);
        if (withImage && !cold)
          await act(async () => editor.onRemoveImage(file));
      }
      const text = path === "superseded preview" ? preview : phrase;
      expect(editor.draft).toBe(text);
      expect(command).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      await act(async () => field.key("Enter"));
      if (cold || unknown) {
        expect(command).not.toHaveBeenCalled();
        expect(currentToasts().at(-1)?.text).toBe(
          "No plan is awaiting approval.",
        );
        expect(prepare).not.toHaveBeenCalled();
      } else
        expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
          expect.objectContaining({
            kind: "send",
            head: cancel ? "leaf" : "parent",
            conversationId: "chat",
            text,
          }),
        ]);
      expect(preparePlan).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
      f.turns = [];
    }
  },
);

it.each(["identical recalled prompt", "mode round trip", "cold prefix"])(
  "%s: native history cannot borrow an ordinary origin for ambiguous or obsolete text",
  (conflict) => {
    const state = {
      id: "chat",
      head: "turn-1",
      enabled: false,
      revision: 1,
      runs: [],
      proposal: null,
    };
    f.state = state;
    const cold = conflict === "cold prefix";
    historyFixture(phrase, cold ? "按计划" : undefined);
    const { client, command, prepare, model } = discussionFixture(
      proposal("").model,
    );
    function Probe() {
      const [step, advance] = useState(0);
      const edit = composer(usePhraseWorkspace(client, prepare)),
        field = useField(edit);
      switch (step) {
        case 0:
          if (cold) expect(edit.draft).toBe("按计划");
          field.change(phrase, "insertText", phrase);
          break;
        case 1:
          if (conflict === "identical recalled prompt") field.key("ArrowUp");
          else if (!cold) f.state = { ...state, enabled: true, revision: 2 };
          break;
        case 2:
          field.change(discussionText, "insertText", discussionText);
          f.state = { ...state, revision: 3 };
          break;
        case 3:
          field.change(cold ? "按计划" : phrase, "historyUndo");
          break;
        case 4:
          if (cold) field.change(phrase, "insertText", "实施");
          else field.change(` ${phrase}`, "insertText", " ");
          break;
        default:
          expect(edit.canSend).toBe(true);
          expect(edit.draft).toBe(cold ? phrase : ` ${phrase}`);
          field.key("Enter");
          expect(currentToasts().at(-1)?.text).toBe(
            "No plan is awaiting approval.",
          );
          return null;
      }
      advance(step + 1);
      return null;
    }
    try {
      renderToStaticMarkup(<Probe />);
      expect(command).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(model).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  { mode: "steer", change: "poll" },
  { mode: "queue", change: "poll" },
  { mode: "steer", change: "commandId" },
  { mode: "queue", change: "epoch" },
])(
  "$mode after native undo and a new $change snapshot belongs only to the original live reply",
  async ({ mode, change }) => {
    f.state = {
      id: "chat",
      head: "turn-1",
      enabled: false,
      revision: 1,
      runs: [],
      proposal: null,
    };
    const live = { commandId: crypto.randomUUID(), epoch: crypto.randomUUID() };
    f.live = live;
    const { client, command, prepare } = discussionFixture(proposal("").model);
    let submit: (() => void) | undefined;
    function Probe() {
      const [step, advance] = useState(0);
      const edit = composer(usePhraseWorkspace(client, prepare)),
        field = useField(edit);
      switch (step) {
        case 0:
          field.change(phrase, "insertText", phrase);
          break;
        case 1:
          field.change(discussionText, "insertText", discussionText);
          f.live =
            change === "poll"
              ? { ...live }
              : { ...live, [change]: crypto.randomUUID() };
          break;
        case 2:
          field.change(phrase, "historyUndo");
          break;
        default:
          expect(edit.draft).toBe(phrase);
          expect(edit.input?.enabled).toBe(true);
          submit = () => field.key("Enter", mode === "queue");
          return null;
      }
      advance(step + 1);
      return null;
    }
    try {
      renderToStaticMarkup(<Probe />);
      expect(command).not.toHaveBeenCalled();
      if (!submit) throw Error("missing live input");
      const before = currentToasts().at(-1)?.id;
      submit();
      if (change === "poll") {
        await vi.waitFor(() =>
          expect(command.mock.calls.map(([c]) => c)).toEqual([
            {
              kind: "conversation-input",
              commandId: expect.any(String),
              conversationId: "chat",
              turnId: live.commandId,
              epoch: live.epoch,
              mode,
              text: phrase,
            },
          ]),
        );
      } else {
        expect(currentToasts().at(-1)?.id).not.toBe(before);
        expect(currentToasts().at(-1)?.text).toBe(
          "No plan is awaiting approval.",
        );
        expect(command).not.toHaveBeenCalled();
      }
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      f.live = undefined;
    }
  },
);

it("a failed mode read allows a newly typed ordinary Send but cannot convert a prior plan confirmation", async () => {
  const p = proposal("Review A");
  f.state = {
    id: "chat",
    revision: 1,
    enabled: true,
    proposal: p,
    runs: [],
    head: "turn-1",
  };
  const { client, command, prepare, model } = discussionFixture(p.model);
  const phrase = "按计划实施";
  let fresh: ChatComposerProps | undefined;
  function Probe() {
    const [step, advance] = useState(0);
    const tree = usePhraseWorkspace(client, prepare),
      edit = composer(tree);
    switch (step) {
      case 0:
        togglePlan(tree);
        break;
      case 1:
        edit.onDraft(phrase);
        break;
      case 2:
        f.state = undefined;
        f.modeError = true;
        break;
      case 3:
        expect(edit.canSend).toBe(true);
        edit.onSend();
        break;
      case 4:
        expect(edit.draft).toBe(phrase);
        expect(prepare).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();
        expect(model).not.toHaveBeenCalled();
        edit.onDraft("");
        break;
      case 5:
        edit.onDraft(phrase);
        break;
      default:
        fresh = edit;
        return tree;
    }
    advance(step + 1);
    return tree;
  }
  try {
    renderToStaticMarkup(<Probe />);
    if (!fresh?.canSend) throw Error("missing ordinary Send");
    pressEnter(fresh);
    await vi.waitFor(() =>
      expect(command.mock.calls.map(([c]) => c)).toEqual([
        expect.objectContaining({
          kind: "send",
          text: phrase,
          conversationId: "chat",
        }),
      ]),
    );
  } finally {
    f.modeError = false;
  }
});

it.each(["steer", "queue"])(
  "%s: a failed mode read cannot repurpose an approval draft or block fresh input to a live turn",
  async (mode) => {
    const p = proposal("Review A");
    f.state = {
      id: "chat",
      revision: 1,
      enabled: true,
      head: "turn-1",
      proposal: p,
      runs: [],
    };
    const phrase = "按计划实施",
      live = { commandId: crypto.randomUUID(), epoch: crypto.randomUUID() };
    const prepare = vi.fn(async () => {});
    const command = vi.fn(async (cmd: WorkbenchCommand) => ({
      kind: "ok",
      value: { kind: "accepted", commandId: cmd.commandId },
    }));
    const client = new ServiceClient(transport({ workbenchCommand: command }));
    let fresh: ChatComposerProps | undefined;
    function Probe() {
      const [step, advance] = useState(0);
      const tree = usePhraseWorkspace(client, prepare),
        edit = composer(tree);
      switch (step) {
        case 0:
          togglePlan(tree);
          break;
        case 1:
          edit.onDraft(phrase);
          break;
        case 2:
          f.live = live;
          f.modeError = true;
          break;
        case 3:
          expect(edit.input?.enabled).toBe(true);
          expect(edit.draft).toBe(phrase);
          edit.input?.onInput("steer");
          expect(command).not.toHaveBeenCalled();
          expect(currentToasts().at(-1)?.text).toContain(
            "Use Start implementation on the plan card",
          );
          break;
        case 4:
          expect(edit.draft).toBe(phrase);
          edit.onDraft("");
          break;
        case 5:
          edit.onDraft(phrase);
          break;
        default:
          fresh = edit;
          return tree;
      }
      advance(step + 1);
      return tree;
    }
    try {
      renderToStaticMarkup(<Probe />);
      if (!fresh?.input?.enabled) throw Error("missing live input");
      pressEnter(fresh, mode === "queue");
      await vi.waitFor(() =>
        expect(command.mock.calls.map(([c]) => c)).toEqual([
          expect.objectContaining({
            kind: "conversation-input",
            mode,
            text: phrase,
            conversationId: "chat",
            turnId: live.commandId,
            epoch: live.epoch,
          }),
        ]),
      );
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      f.live = undefined;
      f.modeError = false;
    }
  },
);

it("approving a plan clears pending exit, and toggling off refuses a stale approval phrase without silent reinterpretation", async () => {
  const model = {
    ...proposal("").model,
    epoch: crypto.randomUUID(),
    catalogId: crypto.randomUUID(),
    conversation: { id: "chat", cwd: "/fixture" },
  };
  const p = decodeWorkflowProposal({
    ...proposal("Review before exit"),
    epoch: model.epoch,
    model,
  });
  f.state = {
    id: "chat",
    revision: 1,
    enabled: true,
    head: "turn-1",
    proposal: p,
    runs: [],
  };
  f.catalog = model;
  const grant = crypto.randomUUID();
  const prepare = vi.fn(async () => {});
  const command = vi.fn(async (cmd: WorkbenchCommand) =>
    cmd.kind === "cadence-prepare"
      ? {
          kind: "ok" as const,
          value: {
            kind: "cadence-grant" as const,
            commandId: cmd.commandId,
            revision: f.state?.revision ?? 0,
            proposal: p,
            expiresAt: Date.now() + 60_000,
            grant,
          },
        }
      : {
          kind: "ok" as const,
          value: { kind: "accepted" as const, commandId: cmd.commandId },
        },
  );
  const client = new ServiceClient(transport({ workbenchCommand: command }));
  vi.spyOn(client, "models").mockResolvedValue({
    kind: "ok",
    value: {
      status: "complete",
      withheld: 0,
      remembered: null,
      entries: [],
      version: model,
      selected: {
        provider: "fixture",
        model: "fixture",
        api: "openai-completions",
        thinking: "low",
        sourceSelectionId: crypto.randomUUID(),
      },
    },
  });
  const root = recoveryRoot();
  let tree!: ReturnType<typeof ChatWorkspace>,
    field!: ReturnType<typeof useField>;
  function Probe() {
    tree = usePhraseWorkspace(client, prepare, prepare);
    field = useField(composer(tree));
    return null;
  }
  const draw = () => act(async () => root.render(<Probe />));
  try {
    await draw();
    // 1. Enter approval phrase in Cadence mode, then toggle Cadence OFF.
    await act(async () => togglePlan(tree));
    await act(async () => field.change(phrase, "insertText", phrase));
    await act(async () => composer(tree).cadence.onClick());
    expect(composer(tree).cadence.armed).toBe(false);
    // Sending the pre-toggle approval phrase must refuse with an exit-specific notice.
    await act(async () => field.key("Enter"));
    expect(command).not.toHaveBeenCalled();
    expect(currentToasts().at(-1)?.text).toContain(
      "before turning Cadence off",
    );
    // Re-entering the text after toggling OFF sends as an atomic ordinary exit-send.
    await act(async () => field.change("", "deleteContentBackward"));
    await act(async () => field.change(phrase, "insertText", phrase));
    await act(async () => field.key("Enter"));
    expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
      expect.objectContaining({
        kind: "send",
        text: phrase,
        exitRevision: 1,
      }),
    ]);

    // 2. Approving a plan clears a lingering pending exit so the next message stays in Cadence.
    command.mockClear();
    f.state = {
      id: "chat",
      revision: 2,
      enabled: true,
      head: "turn-2",
      proposal: p,
      runs: [],
    };
    await draw();
    await act(async () => togglePlan(tree));
    await act(async () => composer(tree).cadence.onClick());
    expect(composer(tree).cadence.armed).toBe(false);
    const planCard = descendant<{ onApprove(): void; canApprove?: boolean }>(
      tree,
      (e) => typeof e.props.onApprove === "function",
    );
    if (!planCard?.canApprove) throw Error("missing approvable PlanCard");
    await act(async () => planCard.onApprove());
    expect(command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-prepare",
      "cadence-approve",
    ]);
    // After approval, pending exit is gone and the toggle stays ON.
    expect(composer(tree).cadence.armed).toBe(true);
    command.mockClear();
    await act(async () =>
      field.change("Check status", "insertText", "Check status"),
    );
    await act(async () => field.key("Enter"));
    expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
      expect.objectContaining({
        kind: "cadence-send",
        intent: "message",
        text: "Check status",
      }),
    ]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    f.catalog = undefined;
  }
});

it("refuses a stale onApprove callback captured before a newer proposal or phraseSource rendered", async () => {
  const model = {
    configRev: 1,
    accessGeneration: 1,
    epoch: crypto.randomUUID(),
    catalogId: crypto.randomUUID(),
    conversation: { id: "chat", cwd: "/fixture" },
  };
  const p1 = decodeWorkflowProposal({
    ...proposal("First plan"),
    epoch: model.epoch,
    model,
  });
  const p2 = decodeWorkflowProposal({
    ...proposal("Second plan"),
    epoch: model.epoch,
    model,
  });
  f.state = {
    id: "chat",
    revision: 1,
    enabled: true,
    head: "turn-1",
    proposal: p1,
    runs: [],
  };
  f.catalog = model;
  const grant = crypto.randomUUID();
  const prepare = vi.fn(async () => {});
  const command = vi.fn(async (cmd: WorkbenchCommand) =>
    cmd.kind === "cadence-prepare"
      ? {
          kind: "ok" as const,
          value: {
            kind: "cadence-grant" as const,
            commandId: cmd.commandId,
            revision: f.state?.revision ?? 0,
            proposal: f.state?.proposal ?? p1,
            expiresAt: Date.now() + 60_000,
            grant,
          },
        }
      : {
          kind: "ok" as const,
          value: { kind: "accepted" as const, commandId: cmd.commandId },
        },
  );
  const client = new ServiceClient(transport({ workbenchCommand: command }));
  const root = recoveryRoot();
  let tree!: ReturnType<typeof ChatWorkspace>;
  function Probe() {
    tree = usePhraseWorkspace(client, prepare, prepare);
    return null;
  }
  const draw = () => act(async () => root.render(<Probe />));
  try {
    await draw();
    await act(async () => togglePlan(tree));
    const staleCard = descendant<{ onApprove(): void; canApprove?: boolean }>(
      tree,
      (e) => typeof e.props.onApprove === "function",
    );
    if (!staleCard?.canApprove) throw Error("missing approvable PlanCard");
    const staleApprove = staleCard.onApprove;
    await act(async () => composer(tree).onDraft(phrase));

    // Observe what T2 inherited before its publication. Its plan read leads
    // the live chat head; the old card and draft must not gain new authority.
    f.state = planSnapshot("turn-2", p1, 2);
    await draw();
    f.state = planSnapshot("turn-2", p2, 3);
    await draw();
    expectPlan(tree, p2.plan.goal, false);
    f.live = { commandId: "turn-2", epoch: p2.epoch };
    await draw();
    expectPlan(tree, p2.plan.goal, false);
    f.live = undefined;
    f.state = { ...f.state, revision: 4 };
    await draw();
    expectPlan(tree, p2.plan.goal, false);
    await act(async () => staleApprove());
    expect(composer(tree).draft).toBe(phrase);
    await act(async () => composer(tree).onSend());
    expect(currentToasts().at(-1)?.text).toContain(
      "Use Start implementation on the plan card",
    );
    expect(command).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    await act(async () => composer(tree).onDraft(""));
    await act(async () => composer(tree).onDraft(phrase));
    await act(async () => composer(tree).onSend());
    expect(command).not.toHaveBeenCalled();
    await act(async () => togglePlan(tree));
    const current = descendant<{ onApprove(): void }>(
      tree,
      (e) => typeof e.props.onApprove === "function",
    );
    if (!current) throw Error("missing new button");
    await act(async () => current.onApprove());
    expect(composer(tree).draft).toBe(phrase);
    expect(command.mock.calls.map(([cmd]) => cmd)).toEqual([
      expect.objectContaining({
        kind: "cadence-prepare",
        proposalId: p2.id,
        digest: p2.digest,
        conversationId: "chat",
        revision: 4,
      }),
      expect.objectContaining({
        kind: "cadence-approve",
        proposalId: p2.id,
        digest: p2.digest,
        conversationId: "chat",
        revision: 4,
        grant,
      }),
    ]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    f.catalog = undefined;
    f.live = undefined;
  }
});

it.each(["same", "leaf", "revision", "attachment", "model", "hide and return"])(
  "rechecks an ordinary confirmation after prepare: %s",
  async (change) => {
    const p = proposal("Protect this run", crypto.randomUUID());
    const state = planSnapshot(crypto.randomUUID(), p, 3);
    const ui = mountedWorkspace(p.epoch);
    const grant = deferred<void>();
    f.catalog = p.model;
    const calls = planDecision(ui, state, undefined, undefined, grant.promise);
    try {
      await ui.read(state);
      await ui.toggle();
      await ui.container.fire(
        "click",
        ui.container.one(".plan-panel").one(".primary"),
      );
      expect(calls).toHaveBeenCalledOnce();
      const next = structuredClone(state);
      if (change === "leaf") f.leaf = "changed";
      if (change === "revision") next.revision++;
      if (change === "attachment") ui.connection.attachmentVersion++;
      if (change === "model") f.catalog = { ...p.model, configRev: 2 };
      if (change === "hide and return") await ui.draw("chat", true);
      await ui.read(next);
      await act(async () => grant.resolve());
      expect(calls.mock.calls.map(([cmd]) => cmd.kind)).toEqual(
        change === "same"
          ? ["cadence-prepare", "cadence-approve"]
          : ["cadence-prepare"],
      );
    } finally {
      grant.resolve();
      f.catalog = undefined;
      await ui.close();
    }
  },
);
