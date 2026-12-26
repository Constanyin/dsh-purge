// Verifies the restored composer rewind UI, settings toggle, runtime allowlist
// gating, subagent-aware menu options, cross-session round fill, and draft sync.
import assert from "node:assert/strict";
import React from "react";
import { create, act } from "react-test-renderer";

globalThis.__COMMUNITY__ = true;

const store = new Map();
const storage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = {
  sessionStorage: storage,
  localStorage: storage,
  location: { origin: "http://fixture", href: "http://fixture" },
  setTimeout: (fn) => setTimeout(fn, 0),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: () => 0,
  clearInterval: () => {},
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
};

const { zh, en, translate } = await import("../src/shared/locale.js");
const {
  ARM_KEY,
  DRAFT_KEY,
  armComposerFill,
  bindRewindHost,
} = await import("../src/state/rewind-draft.js");
const { createRuntime } = await import("../src/state/runtime-lifecycle.js");
const { RewindSetting } = await import("../src/components/rewind-setting.js");
const { RewindSafe, RewindDraftSync } = await import(
  "../src/components/rewind.js"
);

// 0) Unbound-locale panelZh fallback + bilingual key parity
const REWIND_KEYS = [
  "rewind.settings",
  "rewind.show",
  "rewind.readAgain",
  "rewind.label",
  "rewind.aria",
  "rewind.busy",
  "rewind.empty",
  "rewind.fail",
  "rewind.once",
  "rewind.once.hint",
  "rewind.round",
  "rewind.round.hint",
  "rewind.round.subagentsHint",
  "rewind.round.fromSubagentHint",
];
for (const key of REWIND_KEYS) {
  assert.ok(typeof zh[key] === "string" && zh[key].length > 0, `zh missing ${key}`);
  assert.ok(typeof en[key] === "string" && en[key].length > 0, `en missing ${key}`);
  const fallback = translate(key, { count: 2, error: "boom" });
  assert.notEqual(fallback, key, `unbound translate(${key}) fell back to key`);
  assert.equal(fallback.includes("{count}"), false, `unbound translate(${key}) interpolated count`);
}
assert.match(translate("rewind.round.subagentsHint", { count: 2 }), /2/);
assert.match(en["rewind.round.subagentsHint"], /\{count\}/);

const t = (key, params) => {
  const raw = zh[key] || key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : m,
  );
};

const posts = [];
const optionRequests = [];
let visible = false;
let boostReadFails = false;
let saveFails = false;
let optionsHandler = (sid) => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      ok: true,
      kind: "main",
      sessionId: sid,
      hasSubagents: false,
      subagentIds: [],
    }),
});
let rewindHandler = (body) => ({
  ok: true,
  sessionId: "s2",
  parentId: "s1",
  text: "hello again",
  at: Date.now(),
  cleared: true,
  mode: body.mode,
});
let lastUserText = "";

const opened = [];
const drafts = new Map();
let box = "";
const composerActions = [];
const makeInputActions = (onSet) => ({
  state: { getSnapshot: () => ({ draft: box }) },
  setDraft(value) {
    box = value;
    composerActions.push(value);
    onSet?.(value);
  },
  submit() {},
});
const inputActions = makeInputActions();

let selected = "s1";
const sessionRows = {
  s1: { projectionValues: { agentPreset: "preset-a" } },
  s2: { projectionValues: { agentPreset: "preset-a" } },
  s_other: { projectionValues: { agentPreset: "preset-b" } },
  s_missing: {},
  sub1: { projectionValues: { agentPreset: "preset-a" } },
  main1: { projectionValues: { agentPreset: "preset-a" } },
  s_echo: { projectionValues: { agentPreset: "preset-a" } },
};
const conversation = {
  input: {
    shell: (sid) => ({
      state: { getSnapshot: () => ({ draft: drafts.get(sid) || "" }) },
      setDraft(text) {
        drafts.set(sid, text);
      },
    }),
  },
};
const sessions = {
  list: {
    getSnapshot: () => ({ current: selected, byId: sessionRows }),
  },
  scope: (id) => ({ id }),
  sessionOf: () => ({
    getSnapshot: () => ({ queue: [] }),
    updateQueue: async () => {},
  }),
  refresh: async () => {},
};
const uiWorkspace = {
  selection: { getSnapshot: () => ({ sessionId: selected }) },
  openSession(id) {
    opened.push(id);
    selected = id;
  },
};
bindRewindHost({ sessions, uiWorkspace, conversation });

globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(url);
  const path = parsed.pathname;
  const method = (init.method || "GET").toUpperCase();
  if (path === "/dsh-purge/boost") {
    if (method === "GET" && boostReadFails) {
      return {
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: "boost unavailable" }),
      };
    }
    if (method === "POST") {
      if (saveFails) {
        return {
          ok: false,
          status: 500,
          text: async () => JSON.stringify({ error: "save failed" }),
        };
      }
      assert.deepEqual(Object.keys(JSON.parse(init.body)), ["rewind"]);
      visible = JSON.parse(init.body).rewind;
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, rewind: visible }),
    };
  }
  if (path === "/dsh-purge/rewind/options" && method === "GET") {
    const sid = parsed.searchParams.get("sessionId") || "";
    optionRequests.push(sid);
    return optionsHandler(sid);
  }
  if (path === "/dsh-purge/rewind" && method === "POST") {
    const body = JSON.parse(init.body);
    posts.push(body);
    const data = rewindHandler(body);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify(data),
    };
  }
  if (path === "/dsh-purge/last-user" && method === "GET") {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, text: lastUserText }),
    };
  }
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify({ ok: true }),
  };
};

const flush = () => act(async () => new Promise((r) => setTimeout(r, 12)));
const render = async (props) => {
  let tree;
  await act(async () => {
    tree = create(React.createElement(RewindSafe, { t, ...props }));
  });
  return tree;
};
const rewindButtonOf = (tree) =>
  tree.root.findAll(
    (x) => x.type === "button" && x.props.className === "dshp-rewind",
  )[0];
const menuItemsOf = (tree) =>
  tree.root.findAll(
    (x) => x.type === "button" && x.props.className === "dshp-rewind-item",
  );
const textOf = (node) => {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (node.type === "style") return "";
  return textOf(node.children);
};
const menuTextOf = (tree) =>
  menuItemsOf(tree).map((item) => textOf(item)).join("\n");

// 1) RewindSetting initial read error + retry + toggle + save failure recovery
boostReadFails = true;
let settings;
await act(async () => {
  settings = create(React.createElement(RewindSetting));
});
await flush();
assert(settings.root.findByProps({ role: "alert" }), "initial read failure shows alert");
assert.equal(
  settings.root.findByProps({ role: "switch" }).props.disabled,
  true,
  "switch is disabled while read failed",
);
boostReadFails = false;
const retryBtn = settings.root
  .findAllByType("button")
  .find((b) => b.children.join("") === t("rewind.readAgain"));
assert(retryBtn, "retry button renders with rewind.readAgain label");
await act(async () => retryBtn.props.onClick());
await flush();

let tree = await render({ sessionId: "s1", inputActions });
assert.equal(tree.toJSON(), null, "hidden slot renders no placeholder");
const toggle = () => settings.root.findByProps({ role: "switch" });
const set = (checked) =>
  act(async () => toggle().props.onChange({ target: { checked } }));
assert.equal(toggle().props.checked, false);
await set(true);
assert.equal(toggle().props.checked, true);
saveFails = true;
await set(false);
assert(settings.root.findByProps({ role: "alert" }));
assert.equal(toggle().props.checked, true);
assert(rewindButtonOf(tree));
saveFails = false;
await set(false);
assert.equal(tree.toJSON(), null);
await set(true);
await act(async () => settings.unmount());

// 2) Runtime allowlist gating + runtime.onChange immediate re-render + runtime.limited()
const runtime = createRuntime({
  enabled: true,
  preset_mode: "allowlist",
  include_presets: ["preset-a"],
});
runtime.drafts.bindRewindHost({ sessions, uiWorkspace, conversation });
assert.equal(runtime.limited(), true);
assert.equal(runtime.allowed("s1"), true);
assert.equal(runtime.allowed("s_other"), false);
assert.equal(runtime.allowed("s_missing"), false);

let treeAllow = await render({ sessionId: "s1", inputActions, runtime });
let treeDeny = await render({ sessionId: "s_other", inputActions, runtime });
let treeMissing = await render({ sessionId: "s_missing", inputActions, runtime });
await flush();
assert(rewindButtonOf(treeAllow), "allowed preset renders rewind button");
assert.equal(treeDeny.toJSON(), null, "excluded preset hides rewind button");
assert.equal(treeMissing.toJSON(), null, "missing preset hides rewind button");

// In allowlist mode (runtime.limited() === true), menu omits "round" and skips /options fetch
const optionsBeforeLimited = optionRequests.length;
await act(async () => rewindButtonOf(treeAllow).props.onClick());
await flush();
assert.equal(
  menuItemsOf(treeAllow).length,
  1,
  "allowlist mode omits round and keeps only once",
);
assert.equal(
  optionRequests.length,
  optionsBeforeLimited,
  "allowlist mode skips /dsh-purge/rewind/options fetch",
);

// runtime.onChange updates RewindSafe immediately even when active() remains true
await act(async () => {
  runtime.update({
    enabled: true,
    preset_mode: "allowlist",
    include_presets: ["preset-b"],
  });
});
await flush();
assert.equal(
  treeAllow.toJSON(),
  null,
  "runtime.onChange immediately hides s1 when removed from allowlist",
);
assert(
  rewindButtonOf(treeDeny),
  "runtime.onChange immediately shows s_other when added to allowlist",
);

// Switching to preset_mode: "all" lifts limited() and exposes s_missing immediately
await act(async () => {
  runtime.update({ enabled: true, preset_mode: "all" });
});
await flush();
assert.equal(runtime.limited(), false);
assert(rewindButtonOf(treeMissing));
await act(async () => {
  await treeAllow.unmount();
  await treeDeny.unmount();
  await treeMissing.unmount();
});

// 3) Subagent-aware /dsh-purge/rewind/options hints + fallback + stale response guard
await act(async () => tree.unmount());
const openRuntime = createRuntime({ enabled: true, preset_mode: "all" });
openRuntime.drafts.bindRewindHost({ sessions, uiWorkspace, conversation });

// 3a) main with subagents
optionsHandler = (sid) => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      ok: true,
      kind: "main",
      sessionId: sid,
      hasSubagents: true,
      subagentIds: ["c1", "c2"],
    }),
});
tree = await render({ sessionId: "s1", inputActions, runtime: openRuntime });
await flush();
await act(async () => rewindButtonOf(tree).props.onClick());
await flush();
assert.equal(menuItemsOf(tree).length, 2, "menu keeps once and round");
const expectedSubagentsHint = t("rewind.round.subagentsHint", { count: 2 });
assert.match(expectedSubagentsHint, /2/);
assert.match(
  menuTextOf(tree),
  new RegExp(expectedSubagentsHint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
);
await act(async () => tree.unmount());

// 3b) subagent session hint
optionsHandler = (sid) => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      ok: true,
      kind: "subagent",
      sessionId: sid,
      hasSubagents: false,
      subagentIds: [],
    }),
});
tree = await render({ sessionId: "sub1", inputActions, runtime: openRuntime });
await flush();
await act(async () => rewindButtonOf(tree).props.onClick());
await flush();
assert.match(
  menuTextOf(tree),
  new RegExp(t("rewind.round.fromSubagentHint").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
);
await act(async () => tree.unmount());

// 3c) options endpoint failure falls back to default round hint
optionsHandler = () => ({
  ok: false,
  status: 500,
  text: async () => JSON.stringify({ error: "options failed" }),
});
tree = await render({ sessionId: "s1", inputActions, runtime: openRuntime });
await flush();
await act(async () => rewindButtonOf(tree).props.onClick());
await flush();
assert.equal(menuItemsOf(tree).length, 2);
assert.match(
  menuTextOf(tree),
  new RegExp(t("rewind.round.hint").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
);
await act(async () => tree.unmount());

// 3d) stale async /dsh-purge/rewind/options guard across session switch
let resolveSlowS1;
optionsHandler = (sid) => {
  if (sid === "s1") {
    return new Promise((resolve) => {
      resolveSlowS1 = resolve;
    });
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        kind: "main",
        sessionId: sid,
        hasSubagents: false,
        subagentIds: [],
      }),
  });
};
tree = await render({ sessionId: "s1", inputActions, runtime: openRuntime });
await flush();
await act(async () => rewindButtonOf(tree).props.onClick());
await act(async () => {
  tree.update(
    React.createElement(RewindSafe, {
      t,
      sessionId: "s2",
      inputActions,
      runtime: openRuntime,
    }),
  );
});
await flush();
// Reopen menu on s2 if session switch closed it
if (menuItemsOf(tree).length === 0) {
  await act(async () => rewindButtonOf(tree).props.onClick());
  await flush();
}
resolveSlowS1({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      ok: true,
      kind: "main",
      sessionId: "s1",
      hasSubagents: true,
      subagentIds: ["stale1", "stale2", "stale3"],
    }),
});
await flush();
assert.doesNotMatch(
  menuTextOf(tree),
  /3/,
  "stale options response from s1 must not overwrite s2 menu hints",
);
assert.match(
  menuTextOf(tree),
  new RegExp(t("rewind.round.hint").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
);
await act(async () => tree.unmount());

// 4) "once" posts {sessionId, mode:"once"} and refills composer
optionsHandler = (sid) => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      ok: true,
      kind: "main",
      sessionId: sid,
      hasSubagents: false,
      subagentIds: [],
    }),
});
tree = await render({ sessionId: "s1", inputActions });
await flush();
await act(async () => rewindButtonOf(tree).props.onClick());
await flush();
await act(async () =>
  menuItemsOf(tree)[0].props.onClick({
    preventDefault() {},
    stopPropagation() {},
  }),
);
await flush();
assert.deepEqual(posts, [{ sessionId: "s1", mode: "once" }]);
assert.deepEqual(opened, ["s2"], "rewound session is opened");
assert.equal(store.get(DRAFT_KEY + "s2"), "hello again");
assert.equal(drafts.get("s2"), "hello again", "host draft receives the text");

await act(async () => tree.unmount());
box = "";
composerActions.length = 0;
tree = await render({ sessionId: "s2", inputActions });
await flush();
assert.equal(box, "hello again", "armed text lands in the slot composer");
assert.equal(drafts.get("s2"), "hello again");
await act(async () => tree.unmount());

// 5) Cross-session "round" rewind from subagent passes undefined instead of subagent inputActions
store.clear();
drafts.clear();
opened.length = 0;
posts.length = 0;
let subBox = "";
const subActions = [];
const subInputActions = {
  state: { getSnapshot: () => ({ draft: subBox }) },
  setDraft(value) {
    subBox = value;
    subActions.push(value);
  },
  submit() {},
};
rewindHandler = (body) => ({
  ok: true,
  sessionId: "main1",
  parentId: "main1",
  sourceId: body.sessionId,
  mode: body.mode,
  text: "parent round prompt",
  at: Date.now(),
  cleared: true,
});
optionsHandler = (sid) => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      ok: true,
      kind: "subagent",
      sessionId: sid,
      hasSubagents: false,
      subagentIds: [],
    }),
});
tree = await render({
  sessionId: "sub1",
  inputActions: subInputActions,
  runtime: openRuntime,
});
await flush();
await act(async () => rewindButtonOf(tree).props.onClick());
await flush();
await act(async () =>
  menuItemsOf(tree)[1].props.onClick({
    preventDefault() {},
    stopPropagation() {},
  }),
);
await flush();
assert.deepEqual(posts, [{ sessionId: "sub1", mode: "round" }]);
assert.equal(
  subActions.length,
  0,
  "cross-session round rewind must not write parent text to subagent inputActions",
);
assert.equal(subBox, "");
assert.deepEqual(opened, ["main1"]);
assert.equal(drafts.get("main1"), "parent round prompt");
assert.equal(store.get(ARM_KEY + "main1") !== undefined, true);
await act(async () => tree.unmount());

// Mounting RewindDraftSync in main1 delivers the armed parent prompt
box = "";
composerActions.length = 0;
let syncTree;
await act(async () => {
  syncTree = create(
    React.createElement(RewindDraftSync, {
      sessionId: "main1",
      inputActions,
      runtime: openRuntime,
    }),
  );
});
await flush();
assert.equal(box, "parent round prompt");
assert.equal(store.has(ARM_KEY + "main1"), false);
await act(async () => syncTree.unmount());

// 6) Armed fill when hidden + RewindDraftSync echo clear
store.clear();
drafts.clear();
visible = false;
armComposerFill("s2", "restored from host");
assert.equal(store.get(ARM_KEY + "s2") !== undefined, true);
box = "";
composerActions.length = 0;
tree = await render({ sessionId: "s2", inputActions });
await flush();
assert.equal(drafts.get("s2"), "restored from host");
assert.equal(tree.toJSON(), null, "hidden button still restores drafts");
assert.equal(box, "restored from host", "armed text lands in the composer");
assert.equal(store.has(ARM_KEY + "s2"), false, "armed fill is consumed");
await act(async () => tree.unmount());

// Echo clear: when composer still holds the last-user text without an armed fill
box = "echoed prompt";
drafts.set("s_echo", "echoed prompt");
lastUserText = "echoed prompt";
await act(async () => {
  syncTree = create(
    React.createElement(RewindDraftSync, {
      sessionId: "s_echo",
      inputActions,
      runtime: openRuntime,
    }),
  );
});
await flush();
assert.equal(box, "", "echo clear empties matching composer draft");
assert.equal(drafts.get("s_echo"), "");
await act(async () => syncTree.unmount());

console.log(
  "PASS: rewind settings, allowlist gating, subagent-aware menu, cross-session round fill, and draft sync",
);
