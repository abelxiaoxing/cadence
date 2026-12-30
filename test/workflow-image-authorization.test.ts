import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  currentAgreementTerms,
  decodeStoredWorkflowPlan,
  decodeWorkflowPlan,
  decodeWorkflowRequest,
  imageModelForSend,
  readableWorkflowPlan,
  workflowContext,
  workflowProposalInput,
} from "../src/service/contracts/workflow.ts";
import { proposalDigest } from "../src/service/workflow-acceptance.ts";
import { decodeImageModelSelector } from "../src/worker-public.ts";
import { plan } from "./helpers/workflow-plan.ts";

const imageModel = {
  provider: "codex",
  model: "gpt-image-2.6-sunburst",
  api: "openai-images",
};
const directive = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";

it("recognizes only a standalone first line, preserving case and model namespaces", () => {
  expect(imageModelForSend(directive)).toEqual(imageModel);
  expect(imageModelForSend(`/cadence ${directive}\r\nDraw`)).toEqual(
    imageModel,
  );
  expect(
    imageModelForSend("/cadence\n[cadence-image P/org/M.1 A_2]\nDraw"),
  ).toEqual({ provider: "P", model: "org/M.1", api: "A_2" });
  for (const text of [
    "Draw an image with codex/gpt-image-2.6-sunburst",
    `/cadence explain\n${directive}`,
    `\n${directive}`,
    `  ${directive}`,
    `> ${directive}`,
    `\`${directive}\``,
    "[CADENCE-IMAGE codex/m openai-images]",
  ])
    expect(imageModelForSend(text)).toBeUndefined();
});

it("refuses malformed first-line authorization instead of guessing or broadening it", () => {
  for (const text of [
    `${directive} draw this`,
    `${directive} ${directive}`,
    "[cadence-image]",
    "[cadence-image p/m]",
    "[cadence-image p/m *]",
    "[cadence-image p/m api extra]",
    "[cadence-image p/m\napi]",
    "[cadence-image p/../m api]",
    "[cadence-image p/m//v1 api]",
    "[cadence-image p/m api\u202e]",
    `[cadence-image p/${"m".repeat(129)} api]`,
    `[cadence-image ${"p".repeat(129)}/m api]`,
    `[cadence-image p/m ${"a".repeat(129)}]`,
  ])
    expect(imageModelForSend(`/cadence ${text}\nDraw`)).toBeNull();
});

it("keeps the grant outside coordinator plans, closes its wire shape and seals the exact route", () => {
  const terms = plan();
  const sealed = { ...terms, agreementVersion: 1 as const, imageModel };
  const request = {
    action: "deliver",
    model: {
      epoch: randomUUID(),
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
    plan: terms,
    imageGrant: { sendId: randomUUID(), imageModel },
  };
  expect(decodeWorkflowRequest(request)).toEqual(request);
  expect(() => decodeWorkflowPlan({ ...terms, imageModel })).toThrow(
    "imageModel",
  );
  expect(() => workflowProposalInput({ ...terms, imageModel })).toThrow(
    "imageModel",
  );
  expect(() =>
    workflowProposalInput({ continueFrom: randomUUID(), imageModel }),
  ).toThrow("imageModel");
  expect(() =>
    workflowProposalInput({ ...terms, imageGrant: request.imageGrant }),
  ).toThrow("imageGrant");
  for (const invalid of [
    { ...imageModel, baseUrl: "https://example.invalid" },
    { ...imageModel, thinking: "high" },
    { ...imageModel, api: "" },
    { provider: "codex", model: "m" },
    null,
  ]) {
    expect(() => decodeImageModelSelector(invalid)).toThrow();
    expect(() =>
      decodeStoredWorkflowPlan({ ...sealed, imageModel: invalid }),
    ).toThrow();
    expect(() =>
      decodeWorkflowRequest({
        ...request,
        imageGrant: { ...request.imageGrant, imageModel: invalid },
      }),
    ).toThrow();
  }
  expect(decodeStoredWorkflowPlan(sealed)).toEqual(sealed);
  expect(readableWorkflowPlan(sealed)).toContain(directive);
  expect(workflowContext(sealed)).toContain(directive);
  expect(workflowContext(sealed)).toContain("No other paid services");
  const digest = proposalDigest(sealed, undefined, undefined);
  for (const key of ["provider", "model", "api"]) {
    const changed = {
      ...sealed,
      imageModel: { ...imageModel, [key]: "other" },
    };
    expect(proposalDigest(changed, undefined, undefined)).not.toBe(digest);
  }
  const previous = { ...terms, agreementVersion: 1 as const };
  expect(decodeStoredWorkflowPlan(previous)).toEqual(previous);
  expect(decodeStoredWorkflowPlan(terms)).toEqual(terms);
  expect(proposalDigest(previous, undefined, undefined)).not.toBe(digest);
  expect(currentAgreementTerms(sealed)).toEqual(previous);
  expect(workflowContext(previous)).not.toContain("cadence-image");
});
