// Integration and regression checks against the installed DSH 0.3.0-rc.5 host.
// Skips cleanly when the local Desktop packages are absent (e.g. CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ALL_PATCHES,
  gatherState,
  patchDrift,
  patchStatusDetail,
} from "../lib/core.js";
import {
  analyzeRewind,
  applyRewind,
  getPending,
  planRewind,
  wrapSessionDeriveMessages,
} from "../lib/rewind.js";

const AI_BASE =
  process.env.PURGE_RC5_HOST ||
  "C:\\Users\\NPCC\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app\\dsh\\node_modules\\@deepseek-ai";
const HAS_HOST = fs.existsSync(AI_BASE);
const SKIP_OPTS = HAS_HOST
  ? {}
  : { skip: `DSH 0.3.0-rc.5 host not found at ${AI_BASE}` };

async function loadRc5Modules() {
  const mod = (rel) => import(pathToFileURL(path.join(AI_BASE, rel)).href);
  const [{ Session }, { ArraySessionData }, { buildSessionHeader }] =
    await Promise.all([
      mod("dsh-session-store/lib/index.js"),
      mod("dsh-session-data/lib/index.js"),
      mod("dsh-session/lib/index.js"),
    ]);
  return { Session, ArraySessionData, buildSessionHeader };
}

const stubDataService = {
  getState: () => undefined,
  getStates: () => ({}),
};

function makeRc5Session({ Session, ArraySessionData, buildSessionHeader }, id, meta = {}, seedEvents = [], inheritedEventCount = 0) {
  const header = buildSessionHeader(id, { cwd: "/tmp/rc5-test", ...meta });
  const data = new ArraySessionData(
    { header, inheritedEventCount, events: [...seedEvents] },
    stubDataService,
  );
  return Session.fromData(data, { mode: "create" });
}

function appendUserTurn(session, turn, text, { idPrefix = `t${turn}`, close = true, subagents = [] } = {}) {
  session.append("turn/start", { turn });
  session.append(
    "user/message",
    {
      id: `${idPrefix}-u`,
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text }],
    },
    { surfaceOp: "append" },
  );
  for (const childId of subagents) {
    session.append("subagent/catalog", { childId });
  }
  if (close) {
    session.append(
      "assistant/message",
      {
        message: {
          id: `${idPrefix}-a`,
          role: "assistant",
          content: [{ type: "text", text: `reply to ${text}` }],
        },
      },
      { surfaceOp: "append" },
    );
    session.append("turn/end", { turn });
  }
}

function makeCtx({ sessions = new Map(), agents = new Map(), controller = {}, subagents } = {}) {
  const services = {
    sessions: { get: (id) => sessions.get(id) },
    agents: { get: (id) => agents.get(id) },
    sessionController: controller,
    ...(subagents ? { subagents } : {}),
  };
  return {
    get: (name) => services[name],
  };
}

function subagentOwnershipError(sessionId) {
  const err = new Error(`session "${sessionId}" is owned by subagent routing`);
  err.code = "session/agent-busy";
  err.details = { reason: "use subagent delivery for this child session" };
  return err;
}

test("rc.5 host patches #56, #58, #75, #77 match/applied with zero drift and conversation.input.right slot is declared", SKIP_OPTS, async () => {
  const rewindPatches = ALL_PATCHES.filter((p) => [56, 58, 75, 77].includes(p.id));
  assert.equal(rewindPatches.length, 4);

  const detail = await patchStatusDetail(AI_BASE, rewindPatches, { surface: "desktop" });
  for (const id of [56, 58, 75, 77]) {
    assert.ok(
      ["applied", "already", "pending"].includes(detail.status[id]),
      `patch #${id} unexpected status: ${detail.status[id]}`,
    );
  }

  const drift = await patchDrift(AI_BASE, rewindPatches, { surface: "desktop" });
  assert.deepEqual(drift.drifted, [], "no drift on rc.5 rewind patches");
  assert.deepEqual(drift.missing, [], "no missing files on rc.5 rewind patches");

  const state = await gatherState({ aiBase: AI_BASE, surface: "desktop" });
  assert.equal(state.ai_base, AI_BASE);
  for (const id of [56, 58, 75, 77]) {
    assert.notEqual(state.patch_status[id], "drifted", `gatherState patch #${id} must not drift`);
    assert.notEqual(state.patch_status[id], "unmatched", `gatherState patch #${id} must match`);
  }

  const convPkg = JSON.parse(
    fs.readFileSync(path.join(AI_BASE, "dsh-client-ui-conversation", "package.json"), "utf8"),
  );
  assert.equal(convPkg.version, "0.3.0-rc.5");

  const slotsPath = path.join(AI_BASE, "dsh-client-ui-conversation", "src", "client", "contract", "slots.ts");
  if (fs.existsSync(slotsPath)) {
    const slotsSrc = fs.readFileSync(slotsPath, "utf8");
    assert.match(slotsSrc, /'conversation\.input\.right':\s*\{\s*kind:\s*'list';?\s*scope:\s*'session'\s*\}/);
  }
  const convClient = fs.readFileSync(
    path.join(AI_BASE, "dsh-client-ui-conversation", "lib", "client.js"),
    "utf8",
  );
  assert.match(convClient, /conversation\.input\.right/);
});

test("rc.5 dsh-session-store Session + SurfaceManager + deriveMessages accepts clearModelHistory and wrapSessionDeriveMessages", SKIP_OPTS, async () => {
  const rc5 = await loadRc5Modules();
  const session = makeRc5Session(rc5, "rc5-main");
  session.append(
    "system/message",
    { message: { id: "sys-0", role: "system", content: [{ type: "text", text: "system prompt" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(session, 1, "hello rc5");
  assert.equal(session.deriveMessages().length, 3);

  const ctx = makeCtx({ sessions: new Map([["rc5-main", session]]) });
  const res = await applyRewind(ctx, "rc5-main", "once");
  assert.equal(res.ok, true);
  assert.equal(res.cleared, true);
  assert.equal(res.text, "hello rc5");

  // Node 0 system/message remains protected; turn 1 user/assistant nodes are replaced by rewind marker.
  assert.equal(session.surface.nodes[0], 0);
  const marker = session.snapshotEvents().find(
    (e) => e.type === "user/message" && String(e.data?.id || "").startsWith("rewind-"),
  );
  assert.ok(marker, "rewind marker event appended");
  assert.equal(marker.surfaceOp?.op, "replace");
  assert.ok(Array.isArray(marker.sourceEventSeqs) && marker.sourceEventSeqs.length >= 2);

  // deriveMessages omits rewound turn and empty rewind marker; subsequent turns remain intact.
  const after = session.deriveMessages();
  assert.equal(after.length, 1);
  assert.equal(after[0].role, "system");

  wrapSessionDeriveMessages(session);
  appendUserTurn(session, 2, "second turn");
  const afterSecond = session.deriveMessages();
  assert.deepEqual(
    afterSecond.map((m) => m.role),
    ["system", "user", "assistant"],
  );
});

test("rc.5 subagent open-turn cancel and updateQueue ownership fallback", SKIP_OPTS, async () => {
  const rc5 = await loadRc5Modules();

  // Case A: controller.cancel and controller.updateQueue throw subagent ownership error;
  // agent.cancel closes the open turn and agent.inbox.clear() clears queued work.
  const subA = makeRc5Session(rc5, "sub-open-a", {
    origin: "subagent",
    delegationDepth: 1,
    parentSession: "main-a",
  });
  subA.append(
    "system/message",
    { message: { id: "sys-a", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(subA, 1, "completed child turn");
  appendUserTurn(subA, 2, "active child turn", { close: false });
  subA.append("agent/inbox/spliced", { target: "next-turn", inserted: [{ id: "q-1" }] });

  let agentCancelCalls = 0;
  let inboxCleared = false;
  const agentA = {
    phase: { kind: "running", abort: new AbortController() },
    inbox: {
      nextTurn: [{ id: "q-1" }],
      nextStep: [],
      clear() {
        inboxCleared = true;
        this.nextTurn = [];
      },
    },
    cancel() {
      agentCancelCalls += 1;
      if (subA.snapshotEvents().at(-1)?.type !== "turn/end") {
        subA.append("turn/end", { turn: 2 });
      }
    },
  };
  const controllerThrow = {
    cancel({ sessionId }) {
      throw subagentOwnershipError(sessionId);
    },
    async updateQueue({ sessionId }) {
      throw subagentOwnershipError(sessionId);
    },
  };
  const ctxA = makeCtx({
    sessions: new Map([["sub-open-a", subA]]),
    agents: new Map([["sub-open-a", agentA]]),
    controller: controllerThrow,
  });

  const started = Date.now();
  const resA = await applyRewind(ctxA, "sub-open-a", "once");
  assert.ok(Date.now() - started < 3000, "subagent cancel must not wait for 8s timeout");
  assert.equal(resA.ok, true);
  assert.equal(resA.text, "active child turn");
  assert.ok(agentCancelCalls >= 1);
  assert.equal(inboxCleared, true);

  // Case B: subagents.interruptByUser fallback closes open turn when agent is absent.
  const subB = makeRc5Session(rc5, "sub-open-b", {
    origin: "subagent",
    delegationDepth: 1,
    parentSession: "main-b",
  });
  appendUserTurn(subB, 1, "child prompt b", { close: false });
  const interrupted = [];
  const ctxB = makeCtx({
    sessions: new Map([["sub-open-b", subB]]),
    controller: controllerThrow,
    subagents: {
      async interruptByUser(id) {
        interrupted.push(id);
        subB.append("turn/end", { turn: 1 });
      },
    },
  });
  const resB = await applyRewind(ctxB, "sub-open-b", "once");
  assert.equal(resB.ok, true);
  assert.deepEqual(interrupted, ["sub-open-b"]);
});

test("rc.5 seeded subagent inheritedEventCount / session/end-seed boundary", SKIP_OPTS, async () => {
  const rc5 = await loadRc5Modules();
  const now = Date.now();
  const inheritedEvents = [
    { type: "system/message", seq: 0, time: now, surfaceOp: "append", data: { message: { id: "s0", role: "system", content: [{ type: "text", text: "sys" }] } } },
    { type: "turn/start", seq: 1, time: now, data: { turn: 1 } },
    { type: "user/message", seq: 2, time: now, surfaceOp: "append", data: { id: "pu1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "parent prompt" }] } },
    { type: "assistant/message", seq: 3, time: now, surfaceOp: "append", data: { message: { id: "pa1", role: "assistant", content: [{ type: "text", text: "parent reply" }] } } },
    { type: "turn/end", seq: 4, time: now, data: { turn: 1 } },
  ];

  const seeded = makeRc5Session(
    rc5,
    "sub-seeded",
    {
      origin: "subagent",
      delegationDepth: 1,
      parentSession: "main-parent",
      isSeeded: true,
    },
    inheritedEvents,
    inheritedEvents.length,
  );
  // Session.fromData appends session/end-seed { inherited: true } at seq 5.
  assert.equal(seeded.snapshotEvents()[5]?.type, "session/end-seed");
  assert.equal(seeded.snapshotEvents()[5]?.data?.inherited, true);

  const ctx = makeCtx({ sessions: new Map([["sub-seeded", seeded]]) });
  // Without an own closed turn, rewind must refuse rather than touching inherited parent events.
  assert.equal(
    planRewind(seeded.snapshotEvents(), {
      header: seeded.header,
      inheritedEventCount: seeded.inheritedEventCount,
    }).ok,
    false,
  );
  // inheritedEventCount alone (even without a session/end-seed marker) must protect the prefix.
  assert.equal(
    planRewind(inheritedEvents, {
      header: { isSeeded: true, inheritedEventCount: inheritedEvents.length },
      inheritedEventCount: inheritedEvents.length,
    }).ok,
    false,
  );
  const noOwn = await applyRewind(ctx, "sub-seeded", "once");
  assert.equal(noOwn.ok, false);
  assert.equal(seeded.deriveMessages().length, 3);

  // With a closed own turn after session/end-seed, only the child's own turn is rewound.
  appendUserTurn(seeded, 2, "child own prompt");
  assert.equal(seeded.deriveMessages().length, 5);
  const own = await applyRewind(ctx, "sub-seeded", "once");
  assert.equal(own.ok, true);
  assert.equal(own.text, "child own prompt");
  const texts = seeded.deriveMessages().map((m) => JSON.stringify(m.content)).join(" ");
  assert.match(texts, /parent prompt/);
  assert.match(texts, /parent reply/);
  assert.doesNotMatch(texts, /child own prompt/);
});

test("rc.5 analyzeRewind fromSeq alignment and atomic round preflight", SKIP_OPTS, async () => {
  const rc5 = await loadRc5Modules();
  const now = Date.now();
  const inherited = [
    { type: "system/message", seq: 0, time: now, surfaceOp: "append", data: { message: { id: "s0", role: "system", content: [{ type: "text", text: "sys" }] } } },
    { type: "turn/start", seq: 1, time: now, data: { turn: 1 } },
    { type: "user/message", seq: 2, time: now, surfaceOp: "append", data: { id: "mu1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "round 1" }] } },
    { type: "assistant/message", seq: 3, time: now, surfaceOp: "append", data: { message: { id: "ma1", role: "assistant", content: [{ type: "text", text: "ok" }] } } },
    { type: "turn/end", seq: 4, time: now, data: { turn: 1 } },
  ];

  // Case A: analyzeRewind aligns with planRewind's fromSeq even with a trailing open/aborted turn/start.
  const mainAnalyze = makeRc5Session(rc5, "main-analyze");
  mainAnalyze.append(
    "system/message",
    { message: { id: "sys-analyze", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(mainAnalyze, 1, "round 1", { subagents: ["child-ok", "child-fresh"] });
  // Later aborted/empty open turn/start must not hide turn 1's subagents from analyzeRewind.
  mainAnalyze.append("turn/start", { turn: 2 });

  const info = await analyzeRewind(
    makeCtx({ sessions: new Map([["main-analyze", mainAnalyze]]) }),
    "main-analyze",
  );
  assert.equal(info.ok, true);
  assert.equal(info.kind, "main");
  assert.equal(info.hasSubagents, true);
  assert.deepEqual(info.subagentIds, ["child-ok", "child-fresh"]);

  // Atomic round: child-fresh is seeded with no closed own turn (skipped cleanly after disarm),
  // child-ok has its own closed turn.
  const mainA = makeRc5Session(rc5, "main-a");
  mainA.append(
    "system/message",
    { message: { id: "sys-main", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(mainA, 1, "round 1", { subagents: ["child-ok", "child-fresh"] });

  const childOk = makeRc5Session(rc5, "child-ok", {
    origin: "subagent",
    delegationDepth: 1,
    parentSession: "main-a",
  });
  appendUserTurn(childOk, 1, "child work");

  const childFresh = makeRc5Session(
    rc5,
    "child-fresh",
    { origin: "subagent", delegationDepth: 1, parentSession: "main-a", isSeeded: true },
    inherited,
    inherited.length,
  );
  let freshInboxCleared = false;
  const freshAgent = {
    phase: { kind: "idle" },
    inbox: {
      nextTurn: [{ id: "pending-child" }],
      nextStep: [],
      clear() {
        freshInboxCleared = true;
        this.nextTurn = [];
      },
    },
  };

  const ctxA = makeCtx({
    sessions: new Map([
      ["main-a", mainA],
      ["child-ok", childOk],
      ["child-fresh", childFresh],
    ]),
    agents: new Map([["child-fresh", freshAgent]]),
  });

  const roundOk = await applyRewind(ctxA, "main-a", "round");
  assert.equal(roundOk.ok, true);
  assert.equal(roundOk.mode, "round");
  assert.equal(roundOk.text, "round 1");
  assert.equal(freshInboxCleared, true, "non-rewindable child is still disarmed");
  assert.equal(mainA.deriveMessages().length, 1);
  assert.equal(childOk.deriveMessages().length, 0);
  const pendingAfterRound = getPending(ctxA);
  assert.ok(pendingAfterRound, "getPending(ctx) is populated after round rewind");
  assert.equal(pendingAfterRound.sessionId, "main-a");
  assert.equal(pendingAfterRound.parentId, "main-a");

  // Case B: preflight failure on a rewindable child aborts BEFORE mutating main.
  const mainB = makeRc5Session(rc5, "main-b");
  mainB.append(
    "system/message",
    { message: { id: "sys-main-b", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(mainB, 1, "atomic round", { subagents: ["child-bad"] });
  const childBad = makeRc5Session(rc5, "child-bad", {
    origin: "subagent",
    delegationDepth: 1,
    parentSession: "main-b",
  });
  appendUserTurn(childBad, 1, "child bad turn");
  // Break childBad surface right before round preflight (non-writable / missing surface).
  Object.defineProperty(childBad, "surface", { get: () => null });

  const mainEventsBefore = mainB.snapshotEvents().length;
  const mainNodesBefore = [...mainB.surface.nodes];
  const ctxB = makeCtx({
    sessions: new Map([
      ["main-b", mainB],
      ["child-bad", childBad],
    ]),
  });
  const roundFail = await applyRewind(ctxB, "main-b", "round");
  assert.equal(roundFail.ok, false);
  assert.equal(
    mainB.snapshotEvents().length,
    mainEventsBefore,
    "main must not receive rewind marker when child preflight fails",
  );
  assert.deepEqual([...mainB.surface.nodes], mainNodesBefore);
});

test("rc.5 trailing empty/cancelled closed turn does not block analyzeRewind or once/round rewind", SKIP_OPTS, async () => {
  const rc5 = await loadRc5Modules();

  const solo = makeRc5Session(rc5, "solo-empty-tail");
  solo.append(
    "system/message",
    { message: { id: "sys-solo", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(solo, 1, "solo prompt");
  solo.append("turn/start", { turn: 2 });
  solo.append("turn/end", { turn: 2 });

  const onceRes = await applyRewind(
    makeCtx({ sessions: new Map([["solo-empty-tail", solo]]) }),
    "solo-empty-tail",
    "once",
  );
  assert.equal(onceRes.ok, true);
  assert.equal(onceRes.text, "solo prompt");
  assert.equal(solo.deriveMessages().length, 1);

  const main = makeRc5Session(rc5, "main-empty-tail");
  main.append(
    "system/message",
    { message: { id: "sys-met", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(main, 1, "main prompt", { subagents: ["sub-empty-tail"] });
  main.append("turn/start", { turn: 2 });
  main.append("turn/end", { turn: 2 });

  const child = makeRc5Session(rc5, "sub-empty-tail", {
    origin: "subagent",
    delegationDepth: 1,
    parentSession: "main-empty-tail",
  });
  child.append(
    "system/message",
    { message: { id: "sys-set", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(child, 1, "sub work");

  const ctx = makeCtx({
    sessions: new Map([
      ["main-empty-tail", main],
      ["sub-empty-tail", child],
    ]),
  });
  const info = await analyzeRewind(ctx, "main-empty-tail");
  assert.equal(info.ok, true);
  assert.equal(info.hasSubagents, true);
  assert.deepEqual(info.subagentIds, ["sub-empty-tail"]);

  const roundRes = await applyRewind(ctx, "main-empty-tail", "round");
  assert.equal(roundRes.ok, true);
  assert.equal(roundRes.mode, "round");
  assert.equal(roundRes.text, "main prompt");
  assert.equal(main.deriveMessages().length, 1);
  assert.equal(child.deriveMessages().length, 1);
});

test("rc.5 concurrent round rewind and child once rewind do not race on SurfaceManager", SKIP_OPTS, async () => {
  const rc5 = await loadRc5Modules();

  const mainRace = makeRc5Session(rc5, "main-race");
  mainRace.append(
    "system/message",
    { message: { id: "sys-mr", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(mainRace, 1, "race main", { subagents: ["child-race"] });
  mainRace.append("agent/inbox/spliced", { target: "next-turn", inserted: [{ id: "q-race" }] });

  const childRace = makeRc5Session(rc5, "child-race", {
    origin: "subagent",
    delegationDepth: 1,
    parentSession: "main-race",
  });
  childRace.append(
    "system/message",
    { message: { id: "sys-cr", role: "system", content: [{ type: "text", text: "sys" }] } },
    { surfaceOp: "append" },
  );
  appendUserTurn(childRace, 1, "race child");

  const ctxRace = makeCtx({
    sessions: new Map([
      ["main-race", mainRace],
      ["child-race", childRace],
    ]),
    controller: {
      async updateQueue({ sessionId }) {
        if (sessionId === "main-race") {
          await new Promise((r) => setTimeout(r, 30));
        }
      },
    },
  });

  const [roundRes, childRes] = await Promise.all([
    applyRewind(ctxRace, "main-race", "round"),
    applyRewind(ctxRace, "child-race", "once"),
  ]);

  assert.equal(roundRes.ok, true);
  if (!childRes.ok) {
    assert.doesNotMatch(
      String(childRes.error || ""),
      /surface replace|not found in surface/i,
    );
  }
  assert.equal(mainRace.deriveMessages().length, 1);
  assert.equal(childRace.deriveMessages().length, 1);
});
