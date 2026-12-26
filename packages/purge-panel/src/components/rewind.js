// Session composer "回退" (rewind) button ported from YuJunZhiXue/dsh-purge
// 1.1.71 (MIT), integrated with per-instance runtime gating, subagent-aware
// options, and headless draft sync.
import {
  react,
  h,
  useState,
  useEffect,
  useRef,
  Component,
} from "../shared/react.js";
import {
  readRewindVisibility,
  subscribeRewind,
} from "../state/rewind-visibility.js";
import { createPortal } from "react-dom";
import { NS, translate, useT } from "../shared/locale.js";
import { apiJson } from "../api/client.js";
import { legacyDrafts } from "../state/rewind-draft.js";

export const REWIND_CSS = `
.dshp-rewind-wrap{position:relative;display:inline-flex}
.dshp-rewind{appearance:none;display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,currentColor);font:12px/1 var(--ds-font-sans,system-ui,sans-serif);cursor:pointer}
.dshp-rewind:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,currentColor)}
.dshp-rewind:disabled{opacity:.4;cursor:default}
.dshp-rewind svg{display:block}
.dshp-rewind-menu{position:fixed;z-index:2147483000;box-sizing:border-box;width:max-content;min-width:min(220px,calc(100vw - 16px));max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding:4px;border:0;border-radius:12px;background:var(--dsw-specific-menu,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.16));transform:translateY(-100%)}
body[data-ds-dark-theme] .dshp-rewind-menu{background:var(--dsw-specific-menu,#32312d);color:var(--dsw-alias-label-primary,#e6e2db);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,#3f3d38);box-shadow:var(--dsw-elevation-prominent,0 10px 28px rgba(0,0,0,.45))}
.dshp-rewind-item{display:flex;flex-direction:column;gap:2px;width:100%;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;cursor:pointer;font:12px/1.3 var(--ds-font-sans,system-ui,sans-serif)}
.dshp-rewind-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dshp-rewind-item b{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.dshp-rewind-item span{color:var(--dsw-alias-label-tertiary,#9a958c);font-size:11px}
body[data-ds-dark-theme] .dshp-rewind-item span{color:var(--dsw-alias-label-tertiary,#a8a39a)}
`;

// The composer may create a containing block for fixed descendants. Measure
// and render in the same viewport, including when a nested scroller moves.
export class RewindMenu extends Component {
  state = { position: null, options: null };
  fallbackMenuRef = { current: null };
  optionsToken = 0;
  mounted = false;

  menuElementRef() {
    return this.props.menuRef || this.fallbackMenuRef;
  }

  reposition = () => {
    const { anchor } = this.props;
    const menu = this.menuElementRef().current;
    if (!anchor || !menu) return;
    const rect = anchor.getBoundingClientRect();
    const size = menu.getBoundingClientRect();
    const win = anchor.ownerDocument?.defaultView;
    if (!win) return;
    const viewport = win.visualViewport;
    const x = viewport?.offsetLeft ?? 0;
    const y = viewport?.offsetTop ?? 0;
    const right = x + (viewport?.width ?? win.innerWidth);
    const bottom = y + (viewport?.height ?? win.innerHeight);
    const above = rect.top - 8 - size.height;
    const left = Math.max(
      x + 8,
      Math.min(rect.right - size.width, right - size.width - 8),
    );
    const top = Math.max(
      y + 8,
      Math.min(
        above >= y + 8 ? above : rect.bottom + 8,
        bottom - size.height - 8,
      ),
    );
    const prev = this.state.position;
    if (!prev || left !== prev.left || top !== prev.top)
      this.setState({ position: { left, top } });
  };

  loadOptions() {
    const { sessionId, runtime } = this.props;
    const limited = !!runtime?.limited?.();
    const token = ++this.optionsToken;
    if (!sessionId || limited) {
      if (this.state.options !== null) this.setState({ options: null });
      return;
    }
    apiJson(
      "/dsh-purge/rewind/options?sessionId=" + encodeURIComponent(sessionId),
    )
      .then((data) => {
        if (!this.mounted || this.optionsToken !== token) return;
        if (
          this.props.sessionId !== sessionId ||
          this.props.runtime?.limited?.()
        )
          return;
        if (data && data.ok) {
          this.setState({ options: { sessionId, data } });
        } else if (this.state.options !== null) {
          this.setState({ options: null });
        }
      })
      .catch(() => {
        if (!this.mounted || this.optionsToken !== token) return;
        if (this.state.options !== null) this.setState({ options: null });
      });
  }

  componentDidMount() {
    this.mounted = true;
    this.loadOptions();
    const win = this.props.anchor?.ownerDocument?.defaultView;
    if (!win || typeof createPortal !== "function") return;
    this.win = win;
    this.reposition();
    win.addEventListener("resize", this.reposition);
    win.addEventListener("scroll", this.reposition, true);
    win.visualViewport?.addEventListener("resize", this.reposition);
    win.visualViewport?.addEventListener("scroll", this.reposition);
    if (win.ResizeObserver && this.menuElementRef().current) {
      this.observer = new win.ResizeObserver(this.reposition);
      this.observer.observe(this.props.anchor);
      this.observer.observe(this.menuElementRef().current);
    }
  }

  componentDidUpdate(prevProps) {
    if (
      prevProps.sessionId !== this.props.sessionId ||
      !!prevProps.runtime?.limited?.() !== !!this.props.runtime?.limited?.()
    ) {
      this.loadOptions();
    }
    this.reposition();
  }

  componentWillUnmount() {
    this.mounted = false;
    this.optionsToken++;
    this.win?.removeEventListener("resize", this.reposition);
    this.win?.removeEventListener("scroll", this.reposition, true);
    this.win?.visualViewport?.removeEventListener("resize", this.reposition);
    this.win?.visualViewport?.removeEventListener("scroll", this.reposition);
    this.observer?.disconnect();
  }

  render() {
    const { t, runRewind, anchor, sessionId, runtime } = this.props;
    const menuRef = this.menuElementRef();
    const limited = !!runtime?.limited?.();
    const options =
      this.state.options && this.state.options.sessionId === sessionId
        ? this.state.options.data
        : null;
    const body = anchor?.ownerDocument?.body;
    const portal = body && typeof createPortal === "function";
    const style = portal
      ? {
          ...this.state.position,
          visibility: this.state.position ? "visible" : "hidden",
          transform: "none",
        }
      : {
          position: "absolute",
          right: 0,
          bottom: "calc(100% + 8px)",
          transform: "none",
        };
    const drafts = runtime?.drafts || legacyDrafts;
    const menu = rewindMenuNode(
      t,
      style,
      menuRef,
      runRewind,
      drafts.rewindText,
      { limited, options },
    );
    return portal ? createPortal(menu, body) : menu;
  }
}

function rewindMenuNode(
  t,
  style,
  menuRef,
  runRewind,
  rewindText,
  { limited = false, options = null } = {},
) {
  const roundHint =
    options?.kind === "subagent"
      ? rewindText(
          t,
          "rewind.round.fromSubagentHint",
          "回到主会话并把这一轮发出去的那句放回输入框；相关子代理也会一起回退",
        )
      : options?.kind === "main" && options?.hasSubagents
        ? rewindText(
            t,
            "rewind.round.subagentsHint",
            "把这一轮发出去的那句放回主输入框，并把本轮 {count} 个子代理一并回退",
            { count: options.subagentIds?.length || 0 },
          )
        : rewindText(
            t,
            "rewind.round.hint",
            "把这一轮发出去的那句放回输入框；子代理也只撤这一轮",
          );
  return h(
    "div",
    {
      className: "dshp-rewind-menu",
      role: "menu",
      ref: menuRef,
      style,
    },
    h(
      "button",
      {
        type: "button",
        className: "dshp-rewind-item",
        onMouseDown: (e) => {
          e.preventDefault();
          e.stopPropagation();
        },
        onClick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          runRewind("once");
        },
      },
      h("b", null, rewindText(t, "rewind.once", "回退一次")),
      h(
        "span",
        null,
        rewindText(
          t,
          "rewind.once.hint",
          "把这一轮发出去的那句放回输入框，并清掉这一轮",
        ),
      ),
    ),
    !limited &&
      h(
        "button",
        {
          type: "button",
          className: "dshp-rewind-item",
          onMouseDown: (e) => {
            e.preventDefault();
            e.stopPropagation();
          },
          onClick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            runRewind("round");
          },
        },
        h("b", null, rewindText(t, "rewind.round", "回退上一轮")),
        h("span", null, roundHint),
      ),
  );
}

export class RewindFallback extends Component {
  constructor(p) {
    super(p);
    this.state = { menu: false, busy: false, notice: "" };
    this.wrap = null;
    this.menuRef = { current: null };
    this.mounted = false;
    this.onDoc = (event) => {
      if (this.wrap && this.wrap.contains(event.target)) return;
      if (this.menuRef.current?.contains(event.target)) return;
      this.setState({ menu: false });
    };
  }
  componentDidMount() {
    this.mounted = true;
    if (typeof document !== "undefined" && document.addEventListener)
      document.addEventListener("mousedown", this.onDoc);
  }
  componentWillUnmount() {
    this.mounted = false;
    if (typeof document !== "undefined" && document.removeEventListener)
      document.removeEventListener("mousedown", this.onDoc);
  }
  run(mode) {
    const { runtime, inputActions } = this.props;
    const drafts = runtime?.drafts || legacyDrafts;
    const sessions = drafts.hostSessions();
    const sessionId = this.props.sessionId || drafts.currentSessionId(sessions);
    if (!sessionId || this.state.busy) return;
    if (runtime && !runtime.allowed(sessionId)) return;
    if (mode === "round" && runtime?.limited?.()) return;
    this.setState({ busy: true, menu: false, notice: "" });
    apiJson("/dsh-purge/rewind", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, mode }),
    })
      .then(async (data) => {
        if (!data || !data.ok || !data.sessionId || data.cleared === false) {
          throw new Error((data && data.error) || "没有清掉之前发送的内容");
        }
        drafts.noteRewindAt(data.at);
        const text = drafts.isPluginDraft(data.text) ? "" : data.text || "";
        drafts.armComposerFill(data.sessionId, text);
        await drafts.openRewoundSession(sessions, data.sessionId);
        drafts.scheduleComposerFill(
          data.sessionId,
          text,
          data.sessionId === sessionId ? inputActions : undefined,
        );
        if (this.mounted) this.setState({ busy: false });
      })
      .catch((e) => {
        if (!this.mounted) return;
        this.setState({
          busy: false,
          notice: "回退失败: " + String((e && e.message) || e),
        });
      });
  }
  openMenu() {
    this.setState(({ menu }) => ({ menu: !menu, notice: "" }));
  }
  render() {
    const { runtime } = this.props;
    const drafts = runtime?.drafts || legacyDrafts;
    const sessionId =
      this.props.sessionId || drafts.currentSessionId(drafts.hostSessions());
    const t = this.props.t || translate;
    const label = this.state.busy
      ? drafts.rewindText(t, "rewind.busy", "回退中…")
      : this.state.notice
        ? this.state.notice.slice(0, 18)
        : drafts.rewindText(t, "rewind.label", "回退");
    return h(
      "div",
      {
        className: "dshp-rewind-wrap",
        ref: (node) => {
          this.wrap = node;
        },
      },
      h("style", null, REWIND_CSS),
      h(
        "button",
        {
          type: "button",
          className: "dshp-rewind",
          disabled: this.state.busy || !sessionId,
          onMouseDown: (e) => e.preventDefault(),
          onClick: (e) => {
            e.preventDefault();
            this.openMenu();
          },
        },
        label,
      ),
      this.state.menu
        ? h(RewindMenu, {
            t,
            anchor: this.wrap,
            menuRef: this.menuRef,
            runRewind: (mode) => this.run(mode),
            sessionId,
            runtime,
          })
        : null,
    );
  }
}

export class RewindSafe extends Component {
  constructor(p) {
    super(p);
    this.state = {
      failed: false,
      visible: false,
      runtimeActive: !p.runtime || p.runtime.active(),
      revision: p.runtime?.revision?.() ?? 0,
    };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error) {
    try {
      console.error("[dsh-purge] rewind slot:", error);
    } catch {
      /* ignore */
    }
  }
  bindRuntime(runtime) {
    this.unsubscribeRuntime?.();
    this.unsubscribeChange?.();
    this.unsubscribeRuntime = runtime?.onActiveChange?.((runtimeActive) =>
      this.setState({ runtimeActive }),
    );
    this.unsubscribeChange = runtime?.onChange?.((revision) =>
      this.setState({
        revision,
        runtimeActive: runtime.active(),
      }),
    );
  }
  componentDidMount() {
    this.unsubscribe = subscribeRewind((visible) => this.setState({ visible }));
    this.bindRuntime(this.props.runtime);
    readRewindVisibility().catch(() => {
      // A separately installed panel may be paired with the original backend,
      // which has no visibility preference.
      if (
        typeof __COMMUNITY__ !== "undefined" &&
        !__COMMUNITY__ &&
        this.unsubscribe
      )
        this.setState({ visible: true });
    });
  }
  componentDidUpdate(prevProps) {
    if (prevProps.runtime !== this.props.runtime) {
      this.bindRuntime(this.props.runtime);
      this.setState({
        runtimeActive: !this.props.runtime || this.props.runtime.active(),
        revision: this.props.runtime?.revision?.() ?? 0,
      });
    }
  }
  componentWillUnmount() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeRuntime?.();
    this.unsubscribeRuntime = null;
    this.unsubscribeChange?.();
    this.unsubscribeChange = null;
  }
  render() {
    const { runtime } = this.props;
    const drafts = runtime?.drafts || legacyDrafts;
    const sessionId =
      this.props.sessionId || drafts.currentSessionId(drafts.hostSessions());
    const allowed =
      !runtime ||
      (this.state.runtimeActive &&
        runtime.active() &&
        runtime.allowed(sessionId));
    return h(
      react.Fragment,
      null,
      !this.state.failed && h(RewindDraftSync, this.props),
      this.state.visible && allowed
        ? h(this.state.failed ? RewindFallback : RewindButton, this.props)
        : null,
    );
  }
}

export function RewindDraftSync({
  sessionId: slotSession,
  inputActions,
  runtime,
}) {
  const {
    currentSessionId,
    hostSessions,
    takeArmedFill,
    scheduleComposerFill,
    scheduleEchoClear,
  } = runtime?.drafts || legacyDrafts;
  const sessionId = slotSession || currentSessionId(hostSessions());
  useEffect(() => {
    if (!sessionId || (runtime && !runtime.allowed(sessionId))) return;
    const armed = takeArmedFill(sessionId);
    if (armed) {
      return scheduleComposerFill(sessionId, armed, inputActions);
    }
    return scheduleEchoClear(sessionId, inputActions);
  }, [sessionId, inputActions, runtime]);

  return null;
}

export function RewindButton(props) {
  const fallbackT = useT();
  const t = props.t || fallbackT;
  const { runtime, inputActions } = props;
  const drafts = runtime?.drafts || legacyDrafts;
  const sessions = drafts.hostSessions();
  const sessionId = props.sessionId || drafts.currentSessionId(sessions);
  const wrapRef = useRef(null);
  const menuRef = useRef(null);
  const mountedRef = useRef(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [menu, setMenu] = useState(false);

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  useEffect(() => {
    setMenu(false);
  }, [sessionId]);

  useEffect(() => {
    if (!menu) return;
    if (typeof document === "undefined" || !document.addEventListener)
      return undefined;
    const onDoc = (event) => {
      if (wrapRef.current && wrapRef.current.contains(event.target)) return;
      if (menuRef.current && menuRef.current.contains(event.target)) return;
      setMenu(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [menu]);

  const runRewind = async (mode) => {
    if (!sessionId || busy) return;
    if (runtime && !runtime.allowed(sessionId)) return;
    if (mode === "round" && runtime?.limited?.()) return;
    setBusy(true);
    setMenu(false);
    setNotice("");
    try {
      const data = await apiJson("/dsh-purge/rewind", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, mode }),
      });
      if (!data || !data.ok || !data.sessionId || data.cleared === false) {
        throw new Error((data && data.error) || "没有清掉之前发送的内容");
      }
      drafts.noteRewindAt(data.at);
      const text = drafts.isPluginDraft(data.text) ? "" : data.text || "";
      drafts.armComposerFill(data.sessionId, text);
      await drafts.openRewoundSession(sessions, data.sessionId);
      drafts.scheduleComposerFill(
        data.sessionId,
        text,
        data.sessionId === sessionId ? inputActions : undefined,
      );
    } catch (e) {
      if (mountedRef.current) {
        const message = drafts
          .rewindText(t, "rewind.fail", "回退失败: {error}")
          .replace("{error}", String((e && e.message) || e));
        setNotice(message);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const onClick = (event) => {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    if (!sessionId || busy) return;
    if (menu) {
      setMenu(false);
      return;
    }
    setNotice("");
    setMenu(true);
  };

  const failLabel = notice
    ? notice.length > 18
      ? notice.slice(0, 18) + "…"
      : notice
    : "";
  const label = busy
    ? drafts.rewindText(t, "rewind.busy", "回退中…")
    : failLabel || drafts.rewindText(t, "rewind.label", "回退");
  const title = notice || drafts.rewindText(t, "rewind.aria", "回退");
  return h(
    "div",
    { className: "dshp-rewind-wrap", ref: wrapRef },
    h("style", null, REWIND_CSS),
    h(
      "button",
      {
        type: "button",
        className: "dshp-rewind",
        title,
        "aria-label": drafts.rewindText(t, "rewind.aria", "回退"),
        "aria-expanded": menu ? "true" : "false",
        disabled: busy || !sessionId,
        onMouseDown: (e) => e.preventDefault(),
        onClick,
      },
      h(
        "svg",
        {
          viewBox: "0 0 16 16",
          width: "14",
          height: "14",
          "aria-hidden": true,
        },
        h("path", {
          fill: "currentColor",
          d: "M7.2 3.2 3.4 7l3.8 3.8V8.6c2.8 0 4.7.7 5.9 2.3-.2-2.8-1.9-5.2-5.9-5.6V3.2z",
        }),
      ),
      label,
    ),
    menu
      ? h(RewindMenu, {
          t,
          anchor: wrapRef.current,
          menuRef,
          runRewind,
          sessionId,
          runtime,
        })
      : null,
  );
}

export function installRewindWatch(ctx, runtime) {
  const {
    armComposerFill,
    currentSessionId,
    getRewindSeenAt,
    hostSessions,
    isPluginDraft,
    noteRewindAt,
    openRewoundSession,
    scheduleComposerFill,
  } = runtime?.drafts || legacyDrafts;
  const sessions = (ctx && ctx.sessions) || hostSessions();
  if (!sessions) return () => {};
  let stopped = false;
  let inFlight = false;
  let pausedByHost = false;
  const BASE_INTERVAL_MS = 1200;
  const MAX_INTERVAL_MS = 5000;
  let interval = 0;
  let timer = null;
  const hidden = () =>
    typeof document !== "undefined" && document.hidden === true;
  const schedule = (ms) => {
    if (stopped || hidden() || pausedByHost) ms = 0;
    if (interval === ms || typeof window === "undefined") return;
    if (timer !== null) window.clearInterval?.(timer);
    interval = ms;
    timer = ms ? window.setInterval?.(tick, ms) : null;
  };
  const tick = async (resume = false) => {
    if (stopped || inFlight || hidden() || (pausedByHost && !resume)) return;
    inFlight = true;
    let sawRewind = false;
    // A save, pause or disposal can supersede either in-flight response.
    let revision = runtime?.revision();
    const stale = () => stopped || hidden() || runtime?.revision() !== revision;
    try {
      if (pausedByHost) {
        const state = await apiJson("/dsh-purge/lifecycle");
        if (stale() || !state?.ok) return;
        runtime?.update(state);
        revision = runtime?.revision();
        pausedByHost =
          state.paused ||
          state.resume_restart_required ||
          state.enabled === false;
        if (runtime && !runtime.active()) pausedByHost = true;
        if (pausedByHost) return;
      }
      const data = await apiJson("/dsh-purge/rewind");
      if (stale()) return;
      runtime?.update(data);
      revision = runtime?.revision();
      if (data?.enabled === false || (runtime && !runtime.active())) {
        pausedByHost = true;
        return;
      }
      if (!data || !data.sessionId || !data.at || data.at <= getRewindSeenAt())
        return;
      if (
        runtime &&
        (!runtime.allowed(data.sessionId) || !runtime.allowed(data.parentId))
      )
        return;
      sawRewind = true;
      noteRewindAt(data.at);
      const current = currentSessionId(sessions);
      if (current && current !== data.parentId) return;
      const text = isPluginDraft(data.text) ? "" : data.text || "";
      armComposerFill(data.sessionId, text);
      scheduleComposerFill(data.sessionId, text);
      await openRewoundSession(sessions, data.sessionId);
      if (stopped || hidden() || (runtime && !runtime.allowed(data.sessionId)))
        return;
      scheduleComposerFill(data.sessionId, text);
    } catch (error) {
      // A paused host answers 409 for non-retained routes; stop probing until
      // the page is visible again or the panel reloads.
      if (!stale() && error?.status === 409) {
        pausedByHost = true;
        runtime?.suspend();
      }
    } finally {
      inFlight = false;
      // An old response must not slow down a newly re-enabled instance.
      if (!stale())
        schedule(
          sawRewind || resume
            ? BASE_INTERVAL_MS
            : Math.min(interval * 2, MAX_INTERVAL_MS),
        );
    }
  };
  const onActive = (active) => {
    pausedByHost = !active;
    schedule(BASE_INTERVAL_MS);
  };
  const unsubscribe = runtime?.onActiveChange?.(onActive);
  onActive(!runtime || runtime.active());
  const onVisibility = () => {
    if (stopped) return;
    schedule(BASE_INTERVAL_MS);
    if (!hidden()) void tick(true);
  };
  if (typeof document !== "undefined")
    document.addEventListener?.("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    unsubscribe?.();
    schedule(0);
    if (typeof document !== "undefined")
      document.removeEventListener?.("visibilitychange", onVisibility);
  };
}

export function installRewindUi(ctx, runtime) {
  const drafts = runtime?.drafts || legacyDrafts;
  drafts.bindRewindHost(ctx);
  ctx.slots.inject("conversation.input.right", () =>
    ctx.slots.register(
      {
        name: "conversation.input.right",
        id: "dsh-purge-rewind",
        order: 20,
        inject: (sessionId) => ({
          sessionId,
          t: ctx.locale?.bind?.(NS),
          runtime,
        }),
      },
      RewindSafe,
    ),
  );
  ctx.effect(() => installRewindWatch(ctx, runtime), "dsh-purge: rewind watch");
}

export function installRewindDraftSync(ctx, runtime) {
  const drafts = runtime?.drafts || legacyDrafts;
  drafts.bindRewindHost(ctx);
  ctx.slots.inject("conversation.input.right", () =>
    ctx.slots.register(
      {
        name: "conversation.input.right",
        id: "dsh-purge-draft-sync",
        order: 20,
        inject: (sessionId) => ({ sessionId, runtime }),
      },
      RewindDraftSync,
    ),
  );
  ctx.effect(() => installRewindWatch(ctx, runtime), "dsh-purge: rewind watch");
}
