import { describe, expect, it } from "vitest";
import { affectsConversation, hasLaterUserMessage, isAutomatedTurnPreview, type OutlineItem } from "./supersession";

// Ids as BB's conversation outline and timeline rows write them.
const ASK = "thr_a:assistant:kind:assistant|turn:t12|parent:root|item:i20";
const LATEST = "thr_a:assistant:kind:assistant|turn:t20|parent:root|item:i38";
const OUTLINE: readonly OutlineItem[] = [
  { id: "thr_a:user-seed:1", role: "user" },
  { id: ASK, role: "assistant" },
  { id: "thr_a:user-seed:40", role: "user" },
  { id: LATEST, role: "assistant" },
];

describe("isAutomatedTurnPreview", () => {
  it.each([
    "[bb message from thread: thr_other] Build finished",
    "[bb automation] Nightly check",
    "[bb automation: sync] Triggered",
    "[orchestrator: update] Worker completed",
    "[Perspectives panel] 3 perspectives ready",
    "[Notice] Session resumed",
    "[quota-rotation-handoff] Switching account",
    "[account-switch-handoff] Continuing work",
    "   \n\t [BB MESSAGE FROM THREAD: other] Ping",
    "  [BB AUTOMATION] Case insensitive",
    "[ORCHESTRATOR: done]",
    "[perspectives panel — summary]",
    "[notice] Lowercase notice",
    "[QUOTA-ROTATION-HANDOFF] Uppercase",
    "[Account-Switch-Handoff] Mixed case",
  ])("recognizes automated preview %j", (preview) => {
    expect(isAutomatedTurnPreview(preview)).toBe(true);
  });

  it.each([
    undefined,
    "",
    "Looks good to me",
    "[WIP] looks good",
    "[Note] please check this",
    "[Notice something] custom tag",
    "[bb automationx] not a word boundary",
    "Hello [Notice] mid-sentence",
  ])("treats human or missing preview %j as non-automated", (preview) => {
    expect(isAutomatedTurnPreview(preview)).toBe(false);
  });
});

describe("hasLaterUserMessage", () => {
  it("is true for a reply the user has answered since", () => {
    expect(hasLaterUserMessage(OUTLINE, ASK)).toBe(true);
  });

  it("is false while the reply is the latest exchange", () => {
    expect(hasLaterUserMessage(OUTLINE, LATEST)).toBe(false);
  });

  it("ignores later assistant messages of the same turn", () => {
    const outline: OutlineItem[] = [
      { id: "u1", role: "user" },
      { id: "a1", role: "assistant" },
      { id: "a2", role: "assistant" },
    ];
    expect(hasLaterUserMessage(outline, "a1")).toBe(false);
  });

  it("does not count user messages before the reply", () => {
    expect(hasLaterUserMessage([{ id: "u1", role: "user" }, { id: "a1", role: "assistant" }], "a1")).toBe(false);
  });

  it("ignores a user row listed out of sequence, like BB's rejected steer at the end", () => {
    const stale: OutlineItem = { id: "thr_a:user-seed:30", role: "user" };
    expect(hasLaterUserMessage([...OUTLINE, stale], LATEST)).toBe(false);
    expect(hasLaterUserMessage([...OUTLINE, stale, { id: "thr_a:user-seed:50", role: "user" }], LATEST)).toBe(true);
  });

  it("does not supersede a reply when only automated turns follow it", () => {
    const automatedFollowUps: OutlineItem[] = [
      { id: "thr_a:user-seed:41", role: "user", preview: "[bb message from thread: child] Done" },
      { id: "thr_a:user-seed:42", role: "user", preview: "  [BB AUTOMATION] Scheduled ping" },
      { id: "thr_a:user-seed:43", role: "user", preview: "[orchestrator: status] Ready" },
      { id: "thr_a:user-seed:44", role: "user", preview: "\n[perspectives panel] Results in" },
      { id: "thr_a:user-seed:45", role: "user", preview: "[NOTICE] Context compacted" },
      { id: "thr_a:user-seed:46", role: "user", preview: "[quota-rotation-handoff] Rotated" },
      { id: "thr_a:user-seed:47", role: "user", preview: "[Account-Switch-Handoff] Switched" },
    ];
    expect(hasLaterUserMessage([...OUTLINE, ...automatedFollowUps], LATEST)).toBe(false);
  });

  it("supersedes once a real human reply arrives after automated turns", () => {
    const outline: OutlineItem[] = [
      ...OUTLINE,
      { id: "thr_a:user-seed:41", role: "user", preview: "[bb message from thread: child] Done" },
      { id: "thr_a:user-seed:42", role: "user", preview: "[orchestrator: ping] Checking in" },
      { id: "thr_a:user-seed:43", role: "user", preview: "Ship option B" },
    ];
    expect(hasLaterUserMessage(outline, LATEST)).toBe(true);
  });

  it("still advances highest sequence on automated turns before the anchor so stale steers stay ignored", () => {
    const outline: OutlineItem[] = [
      { id: "thr_a:user-seed:40", role: "user", preview: "[bb automation] Kickoff" },
      { id: LATEST, role: "assistant" },
      { id: "thr_a:user-seed:30", role: "user", preview: "Earlier rejected steer" },
    ];
    expect(hasLaterUserMessage(outline, LATEST)).toBe(false);
  });

  it("treats normal human bracketed text as a human reply", () => {
    const outline: OutlineItem[] = [
      ...OUTLINE,
      { id: "thr_a:user-seed:41", role: "user", preview: "[WIP] looks good" },
    ];
    expect(hasLaterUserMessage(outline, LATEST)).toBe(true);
  });

  it("is unknown when the outline is not loaded or lacks the reply", () => {
    expect(hasLaterUserMessage(null, ASK)).toBeNull();
    expect(hasLaterUserMessage(OUTLINE, "thr_a:assistant:nested")).toBeNull();
  });
});

describe("affectsConversation", () => {
  const appended = (...eventTypes: string[]) => ({ changes: ["events-appended"], metadata: { eventTypes } });

  it("re-reads when a user message is requested or accepted", () => {
    expect(affectsConversation(appended("client/turn/requested"))).toBe(true);
    expect(affectsConversation(appended("item/agentMessage/delta", "turn/input/accepted"))).toBe(true);
  });

  it("skips streaming and tool progress", () => {
    expect(affectsConversation(appended("item/agentMessage/delta"))).toBe(false);
    expect(affectsConversation(appended("item/started", "item/completed", "thread/tokenUsage/updated"))).toBe(false);
  });

  it("re-reads appends of unknown events and rewritten history", () => {
    expect(affectsConversation({ changes: ["events-appended"] })).toBe(true);
    expect(affectsConversation({ changes: ["history-rewritten"] })).toBe(true);
  });

  it("skips changes that leave the messages alone", () => {
    expect(affectsConversation({ changes: ["status-changed", "title-changed", "read-state-changed"] })).toBe(false);
  });
});
