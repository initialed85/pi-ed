/**
 * A fake Pi for the extensions.
 *
 * Pi loads an extension as a module whose default export is `function (pi: ExtensionAPI)`, then
 * drives it with lifecycle events and a per-call `ExtensionContext` (see
 * docs/extensions.md in the installed package). Nothing in this repo talks to a model, a provider
 * or a TUI, so the whole harness is a recording double: it keeps every registration the extension
 * makes and every call the extension performs, and the tests assert on those.
 *
 * Unknown API members throw instead of being silently absent. That is deliberate: the extensions
 * are characterised against a snapshot of the registrations they make today, so if one starts
 * using a Pi method the harness has not modelled, the test fails loudly rather than exercising a
 * half-built code path.
 */

export type AnyHandler = (...args: any[]) => any;

export interface ToolDefinitionLike {
  name: string;
  label?: string;
  description?: string;
  promptSnippet?: string;
  /** Pi renders these as rule bullets in the <rules> section while this tool is active. */
  promptGuidelines?: string[];
  parameters?: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
  execute?: (toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) => any;
  renderCall?: (args: any, theme: any, context: any) => any;
  renderResult?: (result: any, options: { expanded: boolean }, theme: any, context: any) => any;
  [key: string]: unknown;
}

export interface CommandDefinitionLike {
  description?: string;
  handler?: (args: string, ctx: any) => any;
  getArgumentCompletions?: (prefix: string) => any;
  [key: string]: unknown;
}

export interface RecordedNotification {
  message: string | undefined;
  level: string | undefined;
}

export interface RecordedCall {
  /** Which API member was called. */
  name: string;
  args: unknown[];
}

/** Everything the extension did to the outside world, in call order. */
export interface PiRecord {
  /** Lifecycle event names passed to `pi.on`, in registration order. Not `pi.events`, which is Pi's event bus. */
  lifecycleEvents: string[];
  tools: Map<string, ToolDefinitionLike>;
  commands: Map<string, CommandDefinitionLike>;
  /** What `pi.registerShortcut` was called with. A test "presses" the key by calling the handler with a context. */
  shortcuts: Map<string, { shortcut: string; description?: string; handler: (ctx: any) => any }>;
  flags: Map<string, { options: any; value: boolean | string | undefined }>;
  messageRenderers: Map<string, AnyHandler>;
  entryRenderers: Map<string, AnyHandler>;
  busChannels: Map<string, AnyHandler[]>;
  /** `expandPromptTemplates` is what makes Pi dispatch the text as a registered command instead of sending it to the model. */
  sentUserMessages: Array<{ content: unknown; options?: { deliverAs?: string; expandPromptTemplates?: boolean } }>;
  /** Custom messages an extension injected with pi.sendMessage(), with the delivery options it asked for. */
  sentMessages: Array<{ message: any; options?: { triggerTurn?: boolean; deliverAs?: string } }>;
  appendedEntries: Array<{ type: string; data: unknown }>;
  sessionNames: string[];
  calls: RecordedCall[];
}

export interface FakePi extends PiRecord {
  on(event: string, handler: AnyHandler): () => void;
  registerTool(tool: ToolDefinitionLike): void;
  registerCommand(name: string, options: CommandDefinitionLike): void;
  registerShortcut(shortcut: string, options: { description?: string; handler: (ctx: any) => any }): void;
  registerFlag(name: string, options: any): void;
  registerMessageRenderer(customType: string, renderer: AnyHandler): void;
  registerEntryRenderer(customType: string, renderer: AnyHandler): void;
  getThinkingLevel(): string;
  /** Test helper: the real pi also has setThinkingLevel, with the same effect. */
  setThinkingLevel(level: string): void;
  getFlag(name: string): boolean | string | undefined;
  /** Test helper: Pi fills flags in from the CLI after extensions load. */
  setFlag(name: string, value: boolean | string | undefined): void;
  sendUserMessage(content: unknown, options?: { deliverAs?: string; expandPromptTemplates?: boolean }): void;
  /** pi.sendMessage(): recorded rather than projected, because the assertion that matters is what an
   *  extension injected and how it asked for delivery. */
  sendMessage(message: any, options?: { triggerTurn?: boolean; deliverAs?: string }): void;
  appendEntry(type: string, data?: unknown): void;
  getSessionName(): string | undefined;
  /** Handler(s) an extension registered for an event, in registration order. */
  handlersFor(event: string): AnyHandler[];
  /** Fire an event to every registered handler; returns each handler's result. */
  emit(event: string, payload: any, ctx: any): Promise<any[]>;
  /** Pi's internal event bus (`pi.events`), separate from the lifecycle handlers in `pi.on`. */
  events: { on: (channel: string, cb: AnyHandler) => () => void; emit: (channel: string, data: unknown) => void };
  setSessionName(name: string | undefined): void;
}

const UNIMPLEMENTED = (name: string) => () => {
  throw new Error(`harness: extension called unimplemented pi API "${name}"`);
};

export function createFakePi(): FakePi {
  const record: PiRecord = {
    lifecycleEvents: [],
    tools: new Map(),
    commands: new Map(),
    shortcuts: new Map(),
    flags: new Map(),
    messageRenderers: new Map(),
    entryRenderers: new Map(),
    busChannels: new Map(),
    sentUserMessages: [],
    sentMessages: [],
    appendedEntries: [],
    sessionNames: [],
    calls: [],
  };
  const handlers = new Map<string, AnyHandler[]>();
  let sessionName: string | undefined;
  let thinkingLevel = "high";

  const track = (name: string) => (args: unknown[]) => record.calls.push({ name, args });

  const pi = {
    ...record,
    on(event: string, handler: AnyHandler) {
      record.lifecycleEvents.push(event);
      track(`on:${event}`)([handler]);
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        handlers.set(
          event,
          current.filter((candidate) => candidate !== handler),
        );
      };
    },
    registerTool(tool: ToolDefinitionLike) {
      track("registerTool")([tool.name, tool]);
      if (record.tools.has(tool.name)) throw new Error(`harness: duplicate registerTool "${tool.name}"`);
      record.tools.set(tool.name, tool);
    },
    registerCommand(name: string, options: CommandDefinitionLike) {
      track("registerCommand")([name, options]);
      if (record.commands.has(name)) throw new Error(`harness: duplicate registerCommand "${name}"`);
      record.commands.set(name, options);
    },
    // Recorded rather than dispatched: a key press is a terminal event, and the honest thing a test can do without
    // one is call the handler the way the TUI would.
    registerShortcut(shortcut: string, options: { description?: string; handler: (ctx: any) => any }) {
      track("registerShortcut")([shortcut, options]);
      if (record.shortcuts.has(shortcut)) throw new Error(`harness: duplicate registerShortcut "${shortcut}"`);
      record.shortcuts.set(shortcut, { shortcut, ...options });
    },
    registerFlag(name: string, options: any) {
      track("registerFlag")([name, options]);
      record.flags.set(name, { options, value: options?.default });
    },
    registerMessageRenderer(customType: string, renderer: AnyHandler) {
      track("registerMessageRenderer")([customType]);
      record.messageRenderers.set(customType, renderer);
    },
    registerEntryRenderer(customType: string, renderer: AnyHandler) {
      track("registerEntryRenderer")([customType]);
      record.entryRenderers.set(customType, renderer);
    },
    getThinkingLevel() {
      return thinkingLevel;
    },
    setThinkingLevel(level: string) {
      thinkingLevel = level;
    },
    getFlag(name: string) {
      const flag = record.flags.get(name);
      if (!flag) throw new Error(`harness: extension read unregistered flag "${name}"`);
      return flag.value;
    },
    setFlag(name: string, value: boolean | string | undefined) {
      const flag = record.flags.get(name);
      if (!flag) throw new Error(`harness: cannot set unregistered flag "${name}"`);
      flag.value = value;
    },
    sendUserMessage(content: unknown, options?: { deliverAs?: string; expandPromptTemplates?: boolean }) {
      track("sendUserMessage")([content, options]);
      record.sentUserMessages.push({ content, options });
    },
    sendMessage(message: any, options?: { triggerTurn?: boolean; deliverAs?: string }) {
      track("sendMessage")([message, options]);
      record.sentMessages.push({ message, options });
    },
    appendEntry(type: string, data?: unknown) {
      track("appendEntry")([type, data]);
      record.appendedEntries.push({ type, data });
    },
    getSessionName() {
      return sessionName;
    },
    setSessionName(name: string | undefined) {
      sessionName = name;
    },
    handlersFor(event: string) {
      return [...(handlers.get(event) ?? [])];
    },
    async emit(event: string, payload: any, ctx: any) {
      const list = handlers.get(event) ?? [];
      if (!list.length) throw new Error(`harness: no handler registered for "${event}"`);
      const results = [];
      for (const handler of list) results.push(await handler(payload, ctx));
      return results;
    },
    events: {
      on(channel: string, cb: AnyHandler) {
        track(`events.on:${channel}`)([channel]);
        const list = record.busChannels.get(channel) ?? [];
        list.push(cb);
        record.busChannels.set(channel, list);
        return () => {
          record.busChannels.set(
            channel,
            (record.busChannels.get(channel) ?? []).filter((candidate) => candidate !== cb),
          );
        };
      },
      emit(channel: string, data: unknown) {
        track(`events.emit:${channel}`)([channel, data]);
        for (const cb of record.busChannels.get(channel) ?? []) cb(data, undefined);
      },
    },
  } as FakePi;

  // Anything the extensions have not been written against fails the test instead of the agent.
  for (const method of ["registerToolProvider", "registerProvider", "setSessionName", "getThemes"]) {
    if (!(method in pi)) (pi as any)[method] = UNIMPLEMENTED(method);
  }
  return pi;
}

/** A UI that records instead of drawing. `hasUI: false` paths must not touch it. */
export interface FakeUi {
  notifications: RecordedNotification[];
  widgets: Map<string, unknown>;
  statuses: Map<string, string | undefined>;
  /** What a widget factory built against this double's terminal. `widgets` keeps the factory itself. */
  builtWidgets: Map<string, unknown>;
  /** When set, `ui.custom` rejects with this instead of mounting - the overlay path's failure mode. */
  customError?: unknown;
  /** Overlays `ui.custom` has mounted, oldest first. `close()` runs the `done` callback Pi hands the factory. */
  overlays: FakeOverlay[];
  /** The terminal handed to widget factories and to `ui.custom`. Tests adjust `terminal`, `mode`, and `render`. */
  tui: any;
  theme: typeof fakeTheme;
  notify: (message: string | undefined, level?: string) => void;
  setWidget: (key: string, value: unknown) => void;
  setStatus: (key: string, value: string | undefined) => void;
  custom: (factory: (tui: any, theme: any, keybindings: any, done: (result: any) => void) => any, options?: any) => Promise<void>;
  [key: string]: unknown;
}

export type FakeOverlay = {
  options: any;
  /**
   * Typed, not `any`: a component whose `render` comes back untyped makes every test assertion on a line an implicit
   * `any` parameter, which the typecheck step in CI rejects while vitest happily runs the file. Pi's own overlay
   * components all render to rows of text, so that is what the double promises.
   */
  component: { render(width: number): string[] };
  tui: any;
  closed: boolean;
  close: () => void;
};

/**
 * A terminal double: enough for a `Box`/`Text` tree to render, and enough for overlay layout code to run. The
 * prototype carries `compositeOverlays` because Pi defines it there - an extension that patches it must find it on
 * a prototype and write its own override on the instance, which is what this shape makes testable.
 */
export function createFakeTui(options: { columns?: number; rows?: number; mode?: string; lines?: string[] } = {}) {
  const base = {
    /** Mimics `TuiBase`: while an overlay is mounted, a short render comes back padded to the terminal height. */
    compositeOverlays(lines: string[], _width: number, height: number): string[] {
      const padded = [...lines];
      while (padded.length < height) padded.push("");
      return padded;
    },
  };
  const tui: any = Object.create(base);
  tui.terminal = { columns: options.columns ?? 100, rows: options.rows ?? 24 };
  tui.mode = options.mode ?? "regular";
  tui.render = () => options.lines ?? [];
  tui.overlayStack = [] as Array<{ component?: unknown }>;
  tui.previousLines = [] as string[];
  tui.maxLinesRendered = 0;
  return tui;
}

export function createFakeUi(): FakeUi {
  const ui: FakeUi = {
    notifications: [],
    widgets: new Map(),
    builtWidgets: new Map(),
    statuses: new Map(),
    overlays: [],
    // A wide terminal on purpose: `fakeTheme` writes literal tags into the string, so a component that measures
    // "visible width" sees a longer line than a human would and would wrap at 80 columns. Tests that care about
    // wrapping set `ui.tui.terminal` themselves.
    tui: createFakeTui({ columns: 240 }),
    theme: fakeTheme,
    notify: (message, level) => {
      ui.notifications.push({ message, level });
    },
    setWidget: (key, value) => {
      // Pi's contract is that `setWidget(key, undefined)` clears. A double that keeps the key holding an undefined
      // value lets a test pass on a panel that is still registered and merely empty, which is the difference between
      // "hidden" and "taking up the space anyway".
      if (value === undefined) {
        ui.widgets.delete(key);
        return;
      }
      // Pi builds a widget by calling the factory with its terminal, so the double calls it too. An extension that
      // decides what to draw from the terminal it is handed - which is the only honest way to do it - would
      // otherwise never see one, and would quietly take a different branch in tests than on screen.
      // Pi builds a component by calling the factory with its terminal, so the double calls it too: an extension
      // that decides what to draw from the terminal it is handed - the only honest way to do it - would otherwise
      // never see one and would quietly take a different branch in tests than on screen. The raw value stays in
      // `widgets` (renderer tests build their own component from it), and what Pi would have mounted goes in
      // `builtWidgets`.
      ui.widgets.set(key, value);
      if (!Array.isArray(value) && typeof value === "function") {
        ui.builtWidgets.set(key, (value as (tui: any, theme: any) => any)(ui.tui, ui.theme));
      } else {
        ui.builtWidgets.delete(key);
      }
    },
    setStatus: (key, value) => {
      ui.statuses.set(key, value);
    },
    custom: (factory, options) => {
      // `ui.custom` is the one call in this path that can fail without leaving a trace on screen, so a test can ask
      // for the failure and check that the extension says so rather than swallowing it.
      if (ui.customError !== undefined) return Promise.reject(ui.customError);
      // Modelled the way Pi behaves for the one shape an extension uses this for: an overlay that stays until its
      // `done` is called, and which mounts on the terminal the widget factory was last handed. The promise resolves
      // when it closes, so an extension's `finally` cleanup runs on close rather than on open.
      const tui = ui.tui;
      let settle!: () => void;
      const promise = new Promise<void>((resolve) => {
        settle = () => {
          if (overlay.closed) return;
          overlay.closed = true;
          resolve();
        };
      });
      const component = factory(tui, ui.theme, {}, () => settle());
      const overlay: FakeOverlay = { options, component, tui, closed: false, close: () => settle() };
      ui.overlays.push(overlay);
      // Pi keeps mounted overlays on a stack that the compositor reads; layout code that inspects it needs one.
      if (Array.isArray(tui.overlayStack)) tui.overlayStack.push({ component });
      void promise.finally(() => {
        const stack = tui.overlayStack;
        if (!Array.isArray(stack)) return;
        const at = stack.findIndex((entry: { component?: unknown }) => entry.component === component);
        if (at >= 0) stack.splice(at, 1);
      });
      return promise;
    },
  };
  // setFooter is here rather than modelled because an extension that wants right-aligned per-message
  // stats now writes them as a session entry instead of owning the footer. A future footer call should
  // fail the test rather than draw into a double that is not watching.
  for (const method of ["select", "confirm", "input", "setEditorText", "addAutocompleteProvider", "setFooter"]) {
    ui[method] = UNIMPLEMENTED(`ui.${method}`);
  }
  return ui;
}

export interface ContextOptions {
  mode?: "tui" | "rpc" | "print" | "json";
  hasUI?: boolean;
  cwd?: string;
  idle?: boolean;
  model?: any;
  contextUsage?: { percent: number | null; tokens?: number | null; contextWindow?: number } | undefined;
  /** What `ctx.hasPendingMessages()` answers. A queued prompt is a blocker for idle work. */
  pendingMessages?: boolean;
  signal?: AbortSignal | undefined;
  sessionFile?: string | undefined;
  sessionId?: string | undefined;
  sessionName?: string | undefined;
  /** Session entries the extension sees on its branch, oldest first. */
  branch?: any[];  apiKeyResult?: { ok: true; apiKey?: string; headers?: Record<string, unknown>; env?: Record<string, string> } | { ok: false; error?: string };
  completeResult?: any;
  completeError?: Error;
  /** What `ctx.modelRegistry.streamSimple(...)` resolves its `result()` to. */
  streamResult?: any;
  /** When set, the returned stream rejects from `result()` - the shape of a provider request that failed. */
  streamError?: Error;
  /** What `ctx.sessionManager.buildSessionProjection()` returns as `messages`, oldest first. */
  projectionMessages?: any[];
  /** When set, `ctx.reload()` records the attempt and throws this - the shape of a reload Pi refused. */
  reloadError?: string;
}

/**
 * The context handed to command handlers and lifecycle events. `ui` is typed because tests assert on
 * what an extension showed the user; everything else is deliberately loose so the doubles can carry
 * whatever a future extension reads.
 */
export interface FakeContext {
  ui: FakeUi;
  [key: string]: any;
}

export interface ContextRecord {
  context: FakeContext;
  ui: FakeUi;
  calls: RecordedCall[];
  completed: Array<{ payload: any; options: any }>;
  /**
   * What `ctx.modelRegistry.streamSimple()` was handed, in call order. Recorded separately from `completed`
   * because a cache warm is a stream, not a request Pi's own decision path made.
   */
  streams: Array<{ context: any; options: any }>;
  /**
   * What `ctx.compact()` was asked for, in call order. The callbacks are recorded rather than run: Pi compacts
   * asynchronously and reports through `onComplete`/`onError`, so a test drives the outcome it wants to assert on.
   */
  compacts: Array<{ options: any }>;
  newSessionArgs: Array<{ options: any; setupCalls: unknown[] }>;
  /**
   * Live counters, mutated by the context doubles. Handed out as one object rather than as plain
   * fields, because tests destructure the record and a snapshot of a number taken at destructure
   * time never moves.
   */
  state: { reloads: number; waitIdleCalls: number };
}

/**
 * An `ExtensionContext`/`ExtensionCommandContext` double. The caller decides what is idle, what
 * model is selected, what the model returns, and what the session file is; everything else is
 * recorded for assertions.
 */
export function createContext(options: ContextOptions = {}): ContextRecord {
  const calls: RecordedCall[] = [];
  const completed: Array<{ payload: any; options: any }> = [];
  const streams: Array<{ context: any; options: any }> = [];
  const compacts: Array<{ options: any }> = [];
  const newSessionArgs: Array<{ options: any; setupCalls: unknown[] }> = [];
  const state = { reloads: 0, waitIdleCalls: 0 };
  let idle = options.idle ?? true;
  const ui = createFakeUi();
  const track = (name: string) => (args: unknown[]) => calls.push({ name, args });

  const sessionName = options.sessionName;

  // "not passed" and "passed as undefined" mean different things to these two getters, so the
  // defaults are resolved here rather than with `??` inside them.
  const sessionFile = "sessionFile" in options ? options.sessionFile : "/home/user/.pi/agent/sessions/abc.jsonl";
  const sessionId = "sessionId" in options ? options.sessionId : "11111111-1111-1111-1111-111111111111";

  const context: any = {
    ui,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    cwd: options.cwd ?? "/work",
    scopedModels: [],
    thinkingLevel: "high",
    // "no model selected" is a real state, so an explicit `model: undefined` must not fall back to
    // the default one.
    model: "model" in options ? options.model : { provider: "test-provider", id: "test-model", maxTokens: 32000 },
    signal: options.signal,
    isIdle: () => {
      track("isIdle")([]);
      return idle;
    },
    setIdle(value: boolean) {
      idle = value;
    },
    isProjectTrusted: () => true,
    hasPendingMessages: () => {
      track("hasPendingMessages")([]);
      return options.pendingMessages ?? false;
    },
    abort: () => {
      track("abort")([]);
    },
    shutdown: () => {
      track("shutdown")([]);
    },
    getContextUsage: () => {
      track("getContextUsage")([]);
      return options.contextUsage ?? { percent: 20, tokens: 20000, contextWindow: 100000 };
    },
    compact: (compactOptions?: any) => {
      track("compact")([compactOptions]);
      compacts.push({ options: compactOptions });
    },
    getSystemPrompt: () => "system prompt",
    getSystemPromptOptions: () => ({}),
    sessionManager: {
      getSessionFile: () => {
        track("sessionManager.getSessionFile")([]);
        return sessionFile;
      },
      getSessionId: () => {
        track("sessionManager.getSessionId")([]);
        return sessionId;
      },
      getSessionName: () => {
        track("sessionManager.getSessionName")([]);
        return sessionName;
      },
      appendSessionInfo: (value: string) => {
        track("sessionManager.appendSessionInfo")([value]);
      },
      getBranch: (fromId?: string) => {
        track("sessionManager.getBranch")([fromId]);
        return options.branch ?? [];
      },
      buildContextEntries: () => {
        track("sessionManager.buildContextEntries")([]);
        return fakeBuildContextEntries(options.branch ?? []);
      },
      // Pi's compaction-aware transcript: the summary checkpoint and its retained tail as the model would see them.
      // A warm that rebuilt the branch any other way would send a prefix nobody asks for, so what it reads is this.
      buildSessionProjection: () => {
        track("sessionManager.buildSessionProjection")([]);
        return {
          entries: [],
          messages: options.projectionMessages ?? [],
          thinkingLevel: "high",
          model: null,
        };
      },
    },
    modelRegistry: {
      getApiKeyAndHeaders: async (model: any) => {
        track("modelRegistry.getApiKeyAndHeaders")([model]);
        return (
          options.apiKeyResult ?? {
            ok: true as const,
            apiKey: "test-api-key",
            headers: {},
            env: { TEST_PROVIDER_KEY: "test-api-key" },
          }
        );
      },
      streamSimple: (model: any, context: any, opts: any) => {
        track("modelRegistry.streamSimple")([model, context, opts]);
        streams.push({ context, options: opts });
        // Pi hands back a stream whose `result()` is the whole exchange. A warm only ever reads the result, so
        // that is the whole double: a test can say what the refresh cost, whether it aborted, or that it threw.
        return {
          result: async () => {
            if (options.streamError) throw options.streamError;
            return (
              options.streamResult ?? {
                provider: "rooter",
                model: "auto",
                stopReason: "length",
                usage: { input: 29000, cacheRead: 0, cacheWrite: 0, output: 1 },
              }
            );
          },
          // The real stream is async-iterable: a caller that reads the provider's own chunks (a summary request that
          // wants the box's `timings`) iterates it before calling `result()`. The double yields nothing, so such a
          // caller falls back to `result()` exactly as it does against a provider that sends no extra events.
          async *[Symbol.asyncIterator]() {},
        };
      },
      complete: async (model: any, payload: any, opts: any) => {
        track("modelRegistry.complete")([model, payload, opts]);
        completed.push({ payload, options: opts });
        if (options.completeError) throw options.completeError;
        return (
          options.completeResult ?? {
            content: [{ type: "text", text: "please run the tests" }],
            stopReason: "stop",
            usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
          }
        );
      },
      getModels: () => [],
    },
    waitForIdle: async () => {
      state.waitIdleCalls++;
      track("waitForIdle")([]);
      idle = false;
    },
    reload: async () => {
      track("reload")([]);
      // The attempt is recorded either way: what a caller cares about is whether the reload happened.
      if (options.reloadError) throw new Error(options.reloadError);
      state.reloads++;
    },
    newSession: async (sessionOptions?: any) => {
      const setupCalls: unknown[] = [];
      newSessionArgs.push({ options: sessionOptions, setupCalls });
      track("newSession")([sessionOptions]);
      if (sessionOptions?.setup) {
        await sessionOptions.setup({
          appendSessionInfo: (value: string) => {
            setupCalls.push(value);
            track("sessionManager.appendSessionInfo(via setup)")([value]);
          },
        });
      }
      // Pi hands the withSession() callback a fresh context over the replaced session.
      await sessionOptions?.withSession?.({ ...context });
      return { cancelled: false };
    },
    fork: async () => ({ cancelled: false }),
    switchSession: async () => ({ cancelled: false }),
    navigateTree: async () => ({ cancelled: false }),
  };

  return {
    context,
    ui,
    calls,
    completed,
    streams,
    compacts,
    newSessionArgs,
    state,
  };
}

/**
 * A theme that tags each string with the semantic colour it was rendered in. The renderers are
 * only worth testing if the tests can see which `theme.fg(...)` call produced which fragment.
 */
export const fakeTheme = {
  fg: (kind: string, text: string) => `[${kind}]${text}[/${kind}]`,
  bg: (kind: string, text: string) => `{${kind}}${text}{/${kind}}`,
  bold: (text: string) => `*${text}*`,
  dim: (text: string) => `~${text}~`,
  italic: (text: string) => `_${text}_`,
};

/** The text a `Text`/`Box` tree would paint, for renderer assertions. */
export function painted(rendered: any): string {
  if (rendered == null) return "";
  if (typeof rendered === "string") return rendered;
  const children = rendered.children ?? [];
  const own = typeof rendered.text === "string" ? rendered.text : "";
  if (!children.length) return own;
  return [own, ...children.map(painted)].filter(Boolean).join("\n");
}

/**
 * What a widget would paint, whether the extension stored plain lines or handed Pi a component factory: the
 * factory runs against the fake terminal and theme, and its rows come back tagged by `fakeTheme` so a test can see
 * which colour produced which fragment.
 */
export function renderedWidget(ui: FakeUi, key: string, width = ui.tui?.terminal?.columns ?? 240): string[] | undefined {
  const stored = ui.widgets.get(key);
  if (stored === undefined) return undefined;
  if (Array.isArray(stored)) return stored.map(String);
  const built = ui.builtWidgets.get(key);
  const component = built ?? (stored as (tui: any, theme: any) => any)(ui.tui, ui.theme);
  return component.render(width);
}

/** Load an extension module with the module registry cleared, so module-level state is fresh. */
export async function loadExtension<T>(path: string): Promise<{ default: T }> {
  return (await import(/* @vite-ignore */ path)) as { default: T };
}

/** Convenience: run a command handler against a fresh context. */
export async function runCommand(
  pi: FakePi,
  name: string,
  args: string,
  context: any,
): Promise<void> {
  const command = pi.commands.get(name);
  if (!command) throw new Error(`harness: no command registered as "${name}"`);
  await command.handler?.(args, context);
}

/** Convenience: invoke a tool's execute() the way Pi does. */
export async function callTool(
  pi: FakePi,
  name: string,
  params: any,
  context: any,
  options: { toolCallId?: string; signal?: AbortSignal | undefined } = {},
) {
  const tool = pi.tools.get(name);
  if (!tool) throw new Error(`harness: no tool registered as "${name}"`);
  if (!tool.execute) throw new Error(`harness: tool "${name}" has no execute`);
  return tool.execute(options.toolCallId ?? "call-1", params, options.signal, undefined, context);
}

/**
 * A faithful stand-in for Pi's own `sessionManager.buildContextEntries()`: when the branch contains a compaction,
 * the context Pi sends is the compaction entry, then everything from `firstKeptEntryId` up to the boundary, then
 * everything after it. Older summarised entries are omitted. Pi's version walks a tree; this is the linear case the
 * tests use, and the point of it is that a test can hand the same branch to `getBranch()` and to this and show that
 * an extension counted the wrong one.
 */
export function fakeBuildContextEntries(branch: any[]): any[] {
  let compaction: any = null;
  for (const entry of branch) if (entry.type === "compaction") compaction = entry;
  if (!compaction) return branch;
  const index = branch.findIndex((entry) => entry.id === compaction.id);
  if (index < 0) return branch;
  const out: any[] = [compaction];
  let foundFirstKept = false;
  for (let i = 0; i < index; i++) {
    const entry = branch[i];
    if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
    if (foundFirstKept && !(entry.type === "message" && entry.message?.role === "system")) out.push(entry);
  }
  return [...out, ...branch.slice(index + 1)];
}
