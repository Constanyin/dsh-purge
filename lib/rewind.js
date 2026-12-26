const DRAFT_TTL_MS = 10 * 60 * 1000;
const draftsByInstance = new WeakMap();
function draftsFor(ctx) {
  let drafts = draftsByInstance.get(ctx);
  if (!drafts) {
    drafts = { pendingDrafts: new Map(), lastPending: null, rewindLocks: new Map() };
    draftsByInstance.set(ctx, drafts);
  }
  return drafts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ignoreSettled(value) {
  Promise.resolve(value).catch(() => {});
}

function errorText(err) {
  if (!err) return "回退失败";
  if (typeof err === "string") return err;
  return err.message || err.code || String(err);
}

function asEventList(events) {
  if (Array.isArray(events)) return events;
  if (events && typeof events[Symbol.iterator] === "function") {
    try {
      return [...events];
    } catch {
      return [];
    }
  }
  return [];
}

function service(ctx, name) {
  if (!ctx || typeof ctx.get !== "function") return undefined;
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

function userTextFromEvent(event) {
  const data = event?.data;
  const content = data?.content ?? data?.message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block.type === "text" || typeof block.text === "string") {
      parts.push(String(block.text ?? ""));
    }
  }
  return parts.join("").trim();
}

function isPluginDraft(text) {
  const value = String(text || "").trim();
  if (!value) return false;
  return /^\[MNEMON\]/i.test(value)
    || /MNEMON RUNTIME MEMORY SNAPSHOT/i.test(value)
    || /^MNEMON VIEW TOOLS/im.test(value);
}

function isRewindMarkerEvent(event) {
  if (!event || event.type !== "user/message") return false;
  return !!event.data && isRewindDerivedMessage(event.data);
}

function isHumanUserEvent(event) {
  if (event?.type !== "user/message") return false;
  const source = event.data?.source;
  if (source?.kind === "plugin") return false;
  if (source?.kind && source.kind !== "user") return false;
  const text = userTextFromEvent(event);
  if (!text || isPluginDraft(text)) return false;
  return true;
}

/** 这一轮真正发出去的那句。手打是 user；goal 各轮也算（含 round 0 的首轮 goal）。 */
function isRoundPromptEvent(event) {
  if (!event || event.type !== "user/message" || isRewindMarkerEvent(event)) return false;
  const source = event.data?.source;
  const kind = source?.kind;
  if (kind === "plugin") return false;
  const text = userTextFromEvent(event);
  if (!text || isPluginDraft(text)) return false;
  if (!kind || kind === "user") return true;
  if (kind === "goal") return Number.isFinite(Number(source.round)) && Number(source.round) >= 0;
  return false;
}

/** 最近一轮已经 turn/end 且包含用户本轮提示的边界。跳过尾部空转/中止的空回合，同时保留 turn 窗口语义。 */
function lastClosedTurnBounds(events) {
  const ordered = eventsInOrder(events);
  const list = ordered.map((row) => row.event);
  const endIndices = [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]?.type === "turn/end") endIndices.push(i);
  }
  if (endIndices.length === 0) return null;
  for (let k = endIndices.length - 1; k >= 0; k -= 1) {
    const endIdx = endIndices[k];
    const endEvent = list[endIdx];
    const endSeq = ordered[endIdx].seq;
    const turnNum = endEvent.data?.turn;
    const floorSeq = k > 0 ? ordered[endIndices[k - 1]].seq : -1;
    let hasPrompt = false;
    for (let j = endIdx - 1; j >= 0; j -= 1) {
      const seq = ordered[j].seq;
      if (seq <= floorSeq) break;
      if (isRoundPromptEvent(list[j])) {
        hasPrompt = true;
        break;
      }
    }
    if (!hasPrompt) continue;
    let startSeq = -1;
    for (let j = endIdx - 1; j >= 0; j -= 1) {
      const seq = ordered[j].seq;
      if (seq <= floorSeq) break;
      const e = list[j];
      if (e?.type !== "turn/start") continue;
      if (turnNum == null || e.data?.turn === turnNum) startSeq = seq;
    }
    return { turn: turnNum, startSeq, endSeq, floorSeq };
  }
  return null;
}

function eventsInOrder(events) {
  return asEventList(events)
    .map((event, index) => ({ event, seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : index }))
    .sort((left, right) => left.seq - right.seq);
}

function lastOpenTurn(events) {
  const list = asEventList(events);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const type = list[i]?.type;
    if (type === "turn/start") return list[i];
    if (type === "turn/end") return null;
  }
  return null;
}

function resolveSeedFloorSeq(events, options = {}) {
  let floor = -1;
  const header = options?.header;
  const rawCount = options?.inheritedEventCount ?? header?.inheritedEventCount;
  const count = Number(rawCount);
  if ((header?.isSeeded || (Number.isFinite(count) && count > 0)) && Number.isFinite(count) && count > 0) {
    floor = Math.max(floor, Math.trunc(count) - 1);
  }
  for (const event of asEventList(events)) {
    if (event?.type === "session/end-seed" && event?.data?.inherited === true) {
      const seq = Number(event.seq);
      if (Number.isFinite(seq)) floor = Math.max(floor, seq);
    }
  }
  return floor;
}

function eventsAfterSeed(events, options = {}) {
  const ordered = eventsInOrder(events);
  const seedFloorSeq = resolveSeedFloorSeq(ordered.map((row) => row.event), options);
  if (seedFloorSeq < 0) return ordered.map((row) => row.event);
  return ordered.filter((row) => row.seq > seedFloorSeq).map((row) => row.event);
}

function isSubagentHeader(header) {
  if (!header) return false;
  return header.origin === "subagent" || (header.delegationDepth ?? 0) > 0;
}

export function pendingInboxInserts(events, options = {}) {
  const list = asEventList(events);
  const seedFloorSeq = resolveSeedFloorSeq(list, options);
  let lastEnd = -1;
  let lastStart = -1;
  for (const event of list) {
    const seq = Number(event?.seq);
    if (!Number.isFinite(seq) || seq <= seedFloorSeq) continue;
    if (event?.type === "turn/end") lastEnd = seq;
    if (event?.type === "turn/start") lastStart = seq;
  }
  const after = Math.max(lastEnd, seedFloorSeq);
  const ids = [];
  const seen = new Set();
  for (const event of list) {
    if (!event) continue;
    const seq = Number(event.seq);
    if (!Number.isFinite(seq) || seq <= after) continue;
    if (lastStart > after && seq >= lastStart) continue;
    if (event.type !== "agent/inbox/spliced") continue;
    if (event.data?.target && event.data.target !== "next-turn") continue;
    for (const message of event.data?.inserted || []) {
      const id = message?.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function lastTurnSubagentIds(events, fromSeq = -1, options = {}) {
  const list = asEventList(events);
  const seedFloorSeq = resolveSeedFloorSeq(list, options);
  let floor = Number(fromSeq);
  if (!Number.isFinite(floor) || floor < 0) {
    floor = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const event = list[i];
      if (event?.type !== "turn/start") continue;
      const seq = Number(event.seq);
      if (Number.isFinite(seq) && seq > seedFloorSeq) {
        floor = seq;
        break;
      }
    }
  }
  if (floor < 0) return [];
  const effectiveFloor = Math.max(floor, seedFloorSeq + 1);
  const ids = [];
  const seen = new Set();
  for (const event of list) {
    if (!event) continue;
    const seq = Number(event.seq);
    if (!Number.isFinite(seq) || seq < effectiveFloor) continue;
    if (event.type !== "subagent/catalog" && event.type !== "subagent/descriptor") continue;
    const id = event.data?.childId || event.data?.sessionId || event.data?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function planRewind(events, options = {}) {
  const ordered = eventsInOrder(events);
  const seedFloorSeq = resolveSeedFloorSeq(ordered.map((row) => row.event), options);
  const ownRows = seedFloorSeq >= 0 ? ordered.filter((row) => row.seq > seedFloorSeq) : ordered;
  const ownEvents = ownRows.map((row) => row.event);
  const bounds = lastClosedTurnBounds(ownEvents);
  if (seedFloorSeq >= 0 && !bounds) {
    return { ok: false, error: "没有可回退的上一句" };
  }
  let candidates = ownRows.filter((row) => isRoundPromptEvent(row.event));
  if (bounds) {
    candidates = candidates.filter((row) => row.seq > bounds.floorSeq && row.seq <= bounds.endSeq);
  }
  const last = candidates.at(-1);
  if (!last) {
    return { ok: false, error: "没有可回退的上一句" };
  }
  const fromSeq = bounds && bounds.startSeq >= 0 ? bounds.startSeq : last.seq;
  return {
    ok: true,
    mode: "input",
    text: userTextFromEvent(last.event),
    fromSeq,
    promptSeq: last.seq,
  };
}

/** 回退标记只占表面位置，不能再进下一轮模型请求。 */
export function isRewindDerivedMessage(message) {
  if (!message) return true;
  const id = message.id;
  return message.role === "user" && typeof id === "string" && id.startsWith("rewind-") &&
    Array.isArray(message.content) && message.content.length === 0;
}

/** 只拿掉 fromSeq 及之后的表面节点。系统提示停在节点 0 时不动它。前面连续的回退空标记一并清掉，避免下一次发送还带着上一轮。 */
export function cutSurfaceNodes(nodes, fromSeq, eventAt) {
  const list = (Array.isArray(nodes) ? nodes : []).map((seq) => Number(seq));
  const floor = Number(fromSeq);
  if (!Number.isSafeInteger(floor) || floor < 0) return [];
  const lookup = typeof eventAt === "function" ? eventAt : () => null;
  // A replacement keeps the position of the older event it shadows. Only
  // remove a contiguous suffix belonging to this turn, in surface order.
  let startIdx = list.length;
  while (startIdx > 0 && list[startIdx - 1] >= floor) {
    const event = lookup(list[startIdx - 1]);
    if (event?.type === "system/message") break;
    if (event?.surfaceOp?.op === "replace" && !isRewindMarkerEvent(event)) {
      // Follow nested replacements at the boundary back to their original position.
      let origin = event;
      while (origin?.surfaceOp?.op === "replace") {
        const start = origin.surfaceOp.startSeq;
        if (!Number.isSafeInteger(start) || start < floor || start >= origin.seq) break;
        origin = lookup(start);
      }
      if (!origin || origin.surfaceOp?.op === "replace") break;
    }
    startIdx -= 1;
  }
  if (startIdx === list.length) return [];
  while (startIdx > 0) {
    const prev = lookup(list[startIdx - 1]);
    if (!prev || prev.type === "system/message" || !isRewindMarkerEvent(prev)) break;
    startIdx -= 1;
  }
  if (startIdx === 0 && lookup(list[0])?.type === "system/message") startIdx = 1;
  if (startIdx >= list.length) return [];
  return list.slice(startIdx);
}

function rememberDraft(ctx, sessionId, text, parentId, options = {}) {
  const drafts = draftsFor(ctx);
  const { pendingDrafts } = drafts;
  const rec = {
    sessionId,
    parentId,
    text: text || "",
    at: Date.now(),
  };
  pendingDrafts.set(sessionId, rec);
  if (options.pending !== false) {
    drafts.lastPending = rec;
  }
  const now = Date.now();
  for (const [id, row] of pendingDrafts) {
    if (now - row.at > DRAFT_TTL_MS) pendingDrafts.delete(id);
  }
  return rec;
}

export function getDraft(sessionId, ctx) {
  if (!sessionId || !ctx) return null;
  const { pendingDrafts } = draftsFor(ctx);
  const rec = pendingDrafts.get(sessionId);
  if (!rec) return null;
  if (Date.now() - rec.at > DRAFT_TTL_MS) {
    pendingDrafts.delete(sessionId);
    return null;
  }
  return rec;
}

export function takeDraft(sessionId, ctx) {
  const rec = getDraft(sessionId, ctx);
  if (rec) draftsFor(ctx).pendingDrafts.delete(sessionId);
  return rec;
}

export function getPending(ctx) {
  const lastPending = draftsByInstance.get(ctx)?.lastPending;
  if (!lastPending) return null;
  if (Date.now() - lastPending.at > DRAFT_TTL_MS) {
    draftsFor(ctx).lastPending = null;
    return null;
  }
  return lastPending;
}

export function lastHumanUserText(events) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (isHumanUserEvent(list[i])) return userTextFromEvent(list[i]);
  }
  return "";
}

export async function readLastUserText(ctx, sessionId) {
  if (!sessionId) return { ok: false, text: "", error: "没有当前会话" };
  try {
    const log = await readSessionLog(ctx, sessionId);
    return { ok: true, text: lastHumanUserText(log.events) };
  } catch (err) {
    return { ok: false, text: "", error: errorText(err) };
  }
}

function disposeObservation(observed) {
  try {
    observed?.[Symbol.dispose]?.();
  } catch {
    /* ignore */
  }
}

async function readSessionLog(ctx, sessionId) {
  const store = service(ctx, "sessions");
  const live = store?.get?.(sessionId);
  if (live?.snapshotEvents) {
    return {
      events: asEventList(live.snapshotEvents()),
      header: live.header,
      inheritedEventCount: live.inheritedEventCount,
      cwd: live.header?.cwd,
    };
  }

  const controller = service(ctx, "sessionController");
  if (typeof controller?.inspect === "function") {
    const inspected = await controller.inspect(sessionId);
    return {
      events: asEventList(inspected?.events),
      header: inspected?.meta || inspected?.header,
      inheritedEventCount: inspected?.inheritedEventCount ?? inspected?.meta?.inheritedEventCount ?? inspected?.header?.inheritedEventCount,
      cwd: inspected?.meta?.cwd || inspected?.header?.cwd,
    };
  }

  const query = service(ctx, "sessionQuery");
  if (typeof query?.observeSession === "function") {
    const observed = await query.observeSession(sessionId, { projectionMode: "none" });
    try {
      return {
        events: asEventList(observed?.events),
        header: observed?.header,
        inheritedEventCount: observed?.inheritedEventCount,
        cwd: observed?.header?.cwd,
      };
    } finally {
      disposeObservation(observed);
    }
  }

  throw new Error("找不到当前会话");
}

function cancelSessionTurn(ctx, controller, sessionId) {
  if (!sessionId) return;
  const fallback = () => {
    try {
      const subagents = service(ctx, "subagents");
      if (typeof subagents?.interruptByUser === "function") {
        ignoreSettled(subagents.interruptByUser(sessionId));
      } else if (typeof subagents?.interrupt === "function") {
        ignoreSettled(subagents.interrupt(sessionId, { kind: "user" }));
      }
    } catch { /* ignore */ }
    try {
      const agent = getAgent(ctx, sessionId);
      if (typeof agent?.cancel === "function") {
        ignoreSettled(agent.cancel({ kind: "user" }, { keepInbox: true }));
      }
    } catch { /* ignore */ }
  };
  let invokedFallback = false;
  const ensureFallback = () => {
    if (invokedFallback) return;
    invokedFallback = true;
    fallback();
  };
  if (typeof controller?.cancel !== "function") {
    ensureFallback();
    return;
  }
  try {
    const res = controller.cancel({ sessionId });
    if (res && typeof res.then === "function") {
      res.catch(() => ensureFallback());
    }
  } catch {
    ensureFallback();
  }
  if (isSubagentHeader(liveSession(ctx, sessionId)?.header)) {
    ensureFallback();
  }
}

async function waitTurnClosed(ctx, sessionId, timeoutMs = 8000) {
  const started = Date.now();
  let last = await readSessionLog(ctx, sessionId);
  while (lastOpenTurn(eventsAfterSeed(last.events, last))) {
    if (Date.now() - started >= timeoutMs) {
      throw new Error("回合还在进行，请先点停止再回退");
    }
    await sleep(80);
    last = await readSessionLog(ctx, sessionId);
  }
  return last;
}

function getAgent(ctx, sessionId) {
  const agents = service(ctx, "agents");
  try {
    return agents?.get?.(sessionId) || agents?.agent?.(sessionId) || undefined;
  } catch {
    return undefined;
  }
}

/** 回退后下一句按新请求开，不要接着上一轮的 request/header series。 */
function resetRequestSeries(ctx, sessionId) {
  const agent = getAgent(ctx, sessionId);
  if (!agent) return;
  try { agent.requestHeaderLogged = false; } catch { /* ignore */ }
  try { agent.requestSurfaceGeneration = -1; } catch { /* ignore */ }
  try { agent.frozenMessages?.clear?.(); } catch { /* ignore */ }
}

/** surface replace 后强制丢掉 derive 缓存，避免仍带着被切掉的旧消息。 */
function invalidateDerivedCache(session) {
  if (!session) return;
  try { session.derived = []; } catch { /* ignore */ }
  try { session.derivedNodes = 0; } catch { /* ignore */ }
  try { session.derivedGeneration = -1; } catch { /* ignore */ }
}

export function wrapSessionDeriveMessages(session, active = () => true) {
  if (!session || typeof session.deriveMessages !== "function") return session;
  if (session.__dshPurgeRewindDerive) {
    if (typeof session.__dshPurgeRewindDerive === "object" && !session.__dshPurgeRewindDerive.active())
      session.__dshPurgeRewindDerive.active = active;
    return session;
  }
  const binding = {active};
  const orig = session.deriveMessages;
  session.deriveMessages = function deriveMessagesWithoutRewind(...args) {
    // 抛错不能改成空数组。空历史仍会发出请求，界面停在进行中，模型没有可答的内容。
    const messages = orig.apply(this,args);
    if (!binding.active()) return messages;
    if (!Array.isArray(messages)) return [];
    return messages.filter((message) => !isRewindDerivedMessage(message));
  };
  session.__dshPurgeRewindDerive = binding;
  return session;
}

async function disarmRewoundSession(ctx, sessionId, preloadedLog = null) {
  if (!sessionId) return;
  const controller = service(ctx, "sessionController");
  const agent = getAgent(ctx, sessionId);
  // 只停回退开始时还在跑的那一轮。延迟再 cancel 会把用户刚发出的下一句一起掐掉，界面停在进行中，请求发不出去。
  const runningAbort = agent?.phase?.kind && agent.phase.kind !== "idle" ? agent.phase.abort : null;
  if (runningAbort) {
    try { ignoreSettled(agent.cancel({ kind: "user" }, { keepInbox: true })); } catch { /* ignore */ }
  }

  const ids = [];
  try {
    const log = preloadedLog || await readSessionLog(ctx, sessionId);
    ids.push(...pendingInboxInserts(log.events, log));
  } catch { /* ignore */ }
  try {
    for (const message of [...(agent?.inbox?.nextTurn || []), ...(agent?.inbox?.nextStep || [])]) {
      if (message?.id) ids.push(message.id);
    }
  } catch { /* ignore */ }

  let queueFailed = typeof controller?.updateQueue !== "function";
  const seen = new Set();
  if (!queueFailed) {
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      try {
        await controller.updateQueue({
          sessionId,
          itemId: id,
          action: { kind: "remove" },
        });
      } catch {
        queueFailed = true;
      }
    }
  }
  const stillPending = Boolean(
    agent?.inbox?.hasPending
    || agent?.inbox?.nextTurn?.length
    || agent?.inbox?.nextStep?.length,
  );
  if (queueFailed || stillPending) {
    let cleared = false;
    try {
      if (typeof agent?.inbox?.clear === "function") {
        agent.inbox.clear();
        cleared = true;
      }
    } catch { /* ignore */ }
    if (!cleared || (agent?.phase?.kind && agent.phase.kind !== "idle")) {
      try {
        ignoreSettled(agent?.cancel?.({ kind: "user" }, { keepInbox: false }));
      } catch { /* ignore */ }
    }
  }
}

export function invocationSessionId(invocation) {
  return invocation?.agent?.session?.id
    || invocation?.agent?.sessionId
    || invocation?.agent?.session?.header?.id;
}

async function resolveMainSession(ctx, sessionId) {
  const headers = new Map();
  let currentId = sessionId;
  const seen = new Set();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const log = await readSessionLog(ctx, currentId);
    const header = log.header || {};
    headers.set(currentId, header);
    if (!isSubagentHeader(header) || !header.parentSession) {
      return { sessionId: currentId, log };
    }
    currentId = header.parentSession;
  }
  return { sessionId, log: await readSessionLog(ctx, sessionId) };
}

function liveSession(ctx, sessionId) {
  const store = service(ctx, "sessions");
  try {
    return store?.get?.(sessionId) || null;
  } catch {
    return null;
  }
}

function flatMessageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (!block) return "";
    if (typeof block === "string") return block;
    return typeof block.text === "string" ? block.text : "";
  }).join("");
}

function derivedStillContains(session, text, promptId) {
  const needle = String(text || "").trim();
  if (!needle || typeof session?.deriveMessages !== "function") return false;
  let messages = [];
  try {
    messages = session.deriveMessages();
  } catch {
    return false;
  }
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (!message || message.role === "system" || isRewindDerivedMessage(message)) continue;
    if (promptId && message.id) {
      if (message.id === promptId) return true;
    } else if (flatMessageText(message).includes(needle)) return true;
  }
  return false;
}

function sessionEventLookup(session) {
  let bySeq;
  return (seq) => {
    if (typeof session.eventAt === "function") return session.eventAt(seq);
    bySeq ??= new Map(asEventList(session.snapshotEvents?.()).map(event => [event.seq, event]));
    return bySeq.get(seq);
  };
}

function prepareModelHistoryCut(session, text, fromSeq, promptSeq) {
  if (!session || typeof session.append !== "function" || !session.surface) {
    throw new Error("没有清掉之前发送的内容");
  }
  const eventAt = sessionEventLookup(session);
  const promptId = eventAt(promptSeq)?.data?.id;
  const nodes = session.surface.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    if (derivedStillContains(session, text, promptId)) {
      throw new Error("没有清掉之前发送的内容");
    }
    return { noop: true, promptId };
  }
  const shadowed = cutSurfaceNodes(nodes, fromSeq, eventAt);
  if (nodes.includes(promptSeq) && !shadowed.includes(promptSeq)) {
    throw new Error("无法安全确定本轮回退范围，已保留会话历史");
  }
  if (shadowed.every(seq => isRewindMarkerEvent(eventAt(seq)))) {
    if (derivedStillContains(session, text, promptId)) {
      throw new Error("没有清掉之前发送的内容");
    }
    return { noop: true, promptId };
  }
  const startSeq = shadowed[0];
  const endSeq = shadowed[shadowed.length - 1];
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) {
    throw new Error("没有清掉之前发送的内容");
  }
  return { noop: false, startSeq, endSeq, shadowed, promptId };
}

function commitModelHistoryCut(session, text, prepared) {
  if (prepared.noop) return true;
  const { startSeq, endSeq, shadowed, promptId } = prepared;
  session.append("user/message", {
    id: `rewind-${Date.now().toString(36)}-${shadowed.length}`,
    role: "user",
    source: { kind: "user" },
    content: [],
  }, {
    surfaceOp: { op: "replace", startSeq, endSeq },
    sourceEventSeqs: shadowed,
  });
  invalidateDerivedCache(session);
  const left = new Set((session.surface.nodes || []).map((seq) => Number(seq)));
  if (shadowed.some((seq) => left.has(seq))) {
    throw new Error("没有清掉之前发送的内容");
  }
  if (derivedStillContains(session, text, promptId)) {
    throw new Error("没有清掉之前发送的内容");
  }
  return true;
}

/** 留在当前会话，不另开会话、不开分支。把 fromSeq 起已发送的消息从模型请求里拿掉。 */
function clearModelHistory(session, text, fromSeq, promptSeq) {
  const prepared = prepareModelHistoryCut(session, text, fromSeq, promptSeq);
  return commitModelHistoryCut(session, text, prepared);
}

function withRewindLock(ctx, sessionId, fn) {
  const key = String(sessionId || "");
  if (!key) return fn();
  const { rewindLocks } = draftsFor(ctx);
  const prev = rewindLocks.get(key) || Promise.resolve();
  const next = prev.then(async () => {
    try {
      return await fn();
    } finally {
      if (rewindLocks.get(key) === next) rewindLocks.delete(key);
    }
  }, async () => {
    try {
      return await fn();
    } finally {
      if (rewindLocks.get(key) === next) rewindLocks.delete(key);
    }
  });
  rewindLocks.set(key, next);
  return next;
}

function withRewindLocks(ctx, sessionIds, fn) {
  const keys = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id || "")).filter(Boolean))].sort();
  const runAt = (index) => {
    if (index >= keys.length) return fn();
    return withRewindLock(ctx, keys[index], () => runAt(index + 1));
  };
  return runAt(0);
}

async function doRewindOneSession(ctx, controller, sessionId, options = {}) {
  let log = await readSessionLog(ctx, sessionId);
  if (lastOpenTurn(eventsAfterSeed(log.events, log))) {
    cancelSessionTurn(ctx, controller, sessionId);
    log = await waitTurnClosed(ctx, sessionId);
  }
  const plan = planRewind(log.events, log);
  if (!plan.ok) return plan;

  await disarmRewoundSession(ctx, sessionId, log);
  const session = liveSession(ctx, sessionId);
  if (!options.scoped) wrapSessionDeriveMessages(session);
  let cleared = false;
  try {
    cleared = clearModelHistory(session, plan.text, plan.fromSeq, plan.promptSeq);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
  resetRequestSeries(ctx, sessionId);

  const rec = rememberDraft(ctx, sessionId, plan.text, sessionId);
  return {
    ok: true,
    sessionId,
    parentId: sessionId,
    archived: false,
    cleared,
    text: rec.text,
    cut: plan.mode,
    at: rec.at,
  };
}

async function rewindOneSession(ctx, controller, sessionId, options = {}) {
  return withRewindLock(ctx, sessionId, () => doRewindOneSession(ctx, controller, sessionId, options));
}

export async function analyzeRewind(ctx, sessionId) {
  if (!sessionId) return { ok: false, error: "没有当前会话" };
  try {
    const log = await readSessionLog(ctx, sessionId);
    const kind = isSubagentHeader(log.header) ? "subagent" : "main";
    const preview = kind === "main" ? planRewind(log.events, log) : null;
    const subagentIds = kind === "main"
      ? lastTurnSubagentIds(log.events, preview?.ok ? preview.fromSeq : -1, log)
      : [];
    return {
      ok: true,
      kind,
      sessionId,
      hasSubagents: subagentIds.length > 0,
      subagentIds,
    };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

export async function applyRewind(ctx, sessionId, mode, options = {}) {
  if (!sessionId) return { ok: false, error: "没有当前会话" };
  const controller = service(ctx, "sessionController");

  const action = mode === "round" ? "round" : "once";
  try {
    if (action === "round") {
      const target = await resolveMainSession(ctx, sessionId);
      if (sessionId !== target.sessionId) {
        cancelSessionTurn(ctx, controller, sessionId);
      }
      return await withRewindLock(ctx, target.sessionId, async () => {
        let mainLog = await readSessionLog(ctx, target.sessionId);
        if (lastOpenTurn(eventsAfterSeed(mainLog.events, mainLog))) {
          cancelSessionTurn(ctx, controller, target.sessionId);
          mainLog = await waitTurnClosed(ctx, target.sessionId);
        }
        const mainPlan = planRewind(mainLog.events, mainLog);
        if (!mainPlan.ok) return mainPlan;

        const mainSession = liveSession(ctx, target.sessionId);
        let mainCut;
        try {
          mainCut = prepareModelHistoryCut(mainSession, mainPlan.text, mainPlan.fromSeq, mainPlan.promptSeq);
        } catch (err) {
          return { ok: false, error: errorText(err) };
        }

        const childIds = lastTurnSubagentIds(mainLog.events, mainPlan.fromSeq, mainLog)
          .filter((id) => id && id !== target.sessionId);

        return await withRewindLocks(ctx, childIds, async () => {
          const rewindTargets = [];
          const disarmOnlyChildren = [];
          for (const childId of [...new Set(childIds)]) {
            const childSession = liveSession(ctx, childId);
            if (!childSession) continue;
            let childLog = await readSessionLog(ctx, childId);
            if (lastOpenTurn(eventsAfterSeed(childLog.events, childLog))) {
              cancelSessionTurn(ctx, controller, childId);
              childLog = await waitTurnClosed(ctx, childId);
            }
            const childPlan = planRewind(childLog.events, childLog);
            if (!childPlan.ok) {
              disarmOnlyChildren.push({ sessionId: childId, log: childLog });
              continue;
            }
            let childCut;
            try {
              childCut = prepareModelHistoryCut(childSession, childPlan.text, childPlan.fromSeq, childPlan.promptSeq);
            } catch (err) {
              return { ok: false, error: errorText(err) };
            }
            rewindTargets.push({
              sessionId: childId,
              session: childSession,
              log: childLog,
              plan: childPlan,
              cut: childCut,
            });
          }

          await disarmRewoundSession(ctx, target.sessionId, mainLog);
          if (!options.scoped) wrapSessionDeriveMessages(mainSession);
          const cleared = commitModelHistoryCut(mainSession, mainPlan.text, mainCut);
          resetRequestSeries(ctx, target.sessionId);
          const rec = rememberDraft(ctx, target.sessionId, mainPlan.text, target.sessionId);

          for (const child of disarmOnlyChildren) {
            cancelSessionTurn(ctx, controller, child.sessionId);
            await disarmRewoundSession(ctx, child.sessionId, child.log);
          }

          for (const child of rewindTargets) {
            await disarmRewoundSession(ctx, child.sessionId, child.log);
            if (!options.scoped) wrapSessionDeriveMessages(child.session);
            commitModelHistoryCut(child.session, child.plan.text, child.cut);
            resetRequestSeries(ctx, child.sessionId);
            rememberDraft(ctx, child.sessionId, child.plan.text, child.sessionId, { pending: false });
          }

          return {
            ok: true,
            sessionId: target.sessionId,
            parentId: target.sessionId,
            archived: false,
            cleared,
            text: rec.text,
            cut: mainPlan.mode,
            at: rec.at,
            sourceId: sessionId,
            mode: "round",
          };
        });
      });
    }

    const result = await rewindOneSession(ctx, controller, sessionId, options);
    if (!result.ok) return result;
    return { ...result, sourceId: sessionId, mode: "once" };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}
