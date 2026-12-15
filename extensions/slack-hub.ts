/**
 * Slack, for the Pi session named `slack`: Ed's slack-channel bridge relays `@pi ...` from his Slack to this session,
 * and the `slack` tool answers back (posting as Ed, marked as Pi) and reads Slack.
 *
 * The bridge runs a hub (slack-channel's hub.go) and this extension dials out to it, so Pi can run on another node
 * than the bridge (Ed's home machines, with the bridge on his work laptop). Wire protocol, JSON over one websocket:
 *
 *   -> {type:"register", kind:"pi", name:<session name>, token}     <- {type:"registered"} or {type:"error"}
 *   <- {type:"request", id, text, meta}                              a Slack request: injected as a message
 *   -> {type:"call", id, tool, args}                                 <- {type:"result", id, text, error?}
 *
 * Off unless both PI_SLACK_HUB_URL (ws://host:port/agent, or wss://) and PI_SLACK_HUB_TOKEN are set: no tool, no
 * connection, nothing in the prompt. Only the session whose name is PI_SLACK_SESSION ("slack") connects, and it
 * follows renames. The bridge only lets Pi post or react in threads it delivered to Pi, so this side need not police
 * that. How to reply travels with each request (the bridge appends it), not in the system prompt: AGENTS.md.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const REQUEST_TYPE = "slack-request";
const CALL_TIMEOUT_MS = 120_000;

const Params = Type.Object({
  action: StringEnum(["say", "react", "read", "history", "search", "channel", "user"] as const, {
    description: "say: reply in a thread. react: emoji on a message. read: a thread. history: a channel. search: messages. channel/user: look up ids",
  }),
  channel: Type.Optional(Type.String({ description: "Channel id, #name or @user (their DM): say, react, read, history" })),
  thread_ts: Type.Optional(Type.String({ description: "say: the thread to reply in" })),
  ts: Type.Optional(Type.String({ description: "react: the message; read: the thread" })),
  text: Type.Optional(Type.String({ description: "say: the reply" })),
  emoji: Type.Optional(Type.String({ description: "react: emoji name, e.g. +1" })),
  limit: Type.Optional(Type.Number({ description: "read/history/search: how many" })),
  before: Type.Optional(Type.String({ description: "history/search: ts, date (2026-12-01), or age (7d)" })),
  after: Type.Optional(Type.String({ description: "history/search: ts, date, or age" })),
  all: Type.Optional(Type.Boolean({ description: "history: everything in range" })),
  query: Type.Optional(Type.String({ description: "search: the query; user: name, @handle or email" })),
  in: Type.Optional(Type.String({ description: "search: channel" })),
  from: Type.Optional(Type.String({ description: "search: user" })),
  name: Type.Optional(Type.String({ description: "channel: name to look up" })),
});

interface HubMessage {
  type: string;
  id?: string;
  text?: string;
  error?: string;
  meta?: Record<string, string>;
  kind?: string;
  name?: string;
}

export interface SlackHubOptions {
  url?: string;
  token?: string;
  session?: string;
  /** Injected in tests; defaults to the global WebSocket (Node 22). */
  WebSocketImpl?: typeof WebSocket;
}

export function createSlackHub(pi: ExtensionAPI, options: SlackHubOptions = {}) {
  const url = options.url ?? process.env.PI_SLACK_HUB_URL ?? "";
  const token = options.token ?? process.env.PI_SLACK_HUB_TOKEN ?? "";
  const wanted = options.session ?? process.env.PI_SLACK_SESSION ?? "slack";
  const WS = options.WebSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  const enabled = Boolean(url && token && WS);

  let ws: WebSocket | undefined;
  let registered = false;
  let stopped = true;
  let backoff = 2_000;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let nextId = 1;
  const pending = new Map<string, { resolve: (m: HubMessage) => void; timer: ReturnType<typeof setTimeout> }>();

  const sessionName = (): string | undefined => {
    try {
      return pi.getSessionName() ?? undefined;
    } catch {
      return undefined;
    }
  };

  const failPending = (why: string) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ type: "result", id, error: why });
    }
    pending.clear();
  };

  const disconnect = () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    retry = undefined;
    registered = false;
    const old = ws;
    ws = undefined;
    try {
      old?.close();
    } catch {
      /* already closed */
    }
    failPending("disconnected from the Slack hub");
  };

  const scheduleReconnect = () => {
    if (stopped || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      connect();
    }, backoff);
    (retry as { unref?: () => void }).unref?.();
    backoff = Math.min(backoff * 2, 60_000);
  };

  const onRequest = (m: HubMessage) => {
    pi.sendMessage(
      { customType: REQUEST_TYPE, content: m.text ?? "", display: true, details: { id: m.id, ...(m.meta ?? {}) } },
      // followUp: a request that lands mid-turn waits for the turn rather than steering it
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  function connect() {
    if (!enabled || !WS) return;
    stopped = false;
    const name = sessionName() ?? wanted;
    let sock: WebSocket;
    try {
      sock = new WS(url);
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;
    sock.addEventListener("open", () => {
      sock.send(JSON.stringify({ type: "register", kind: "pi", name, token }));
    });
    sock.addEventListener("message", (ev: MessageEvent) => {
      let m: HubMessage;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.type === "registered") {
        registered = true;
        backoff = 2_000;
      } else if (m.type === "request") {
        onRequest(m);
      } else if (m.type === "result" && m.id && pending.has(m.id)) {
        const p = pending.get(m.id)!;
        pending.delete(m.id);
        clearTimeout(p.timer);
        p.resolve(m);
      } else if (m.type === "error") {
        // a refused registration is not going to start working on its own; keep retrying slowly in case the
        // bridge is being reconfigured, rather than hammering it
        backoff = 60_000;
      }
    });
    sock.addEventListener("close", () => {
      if (ws !== sock) return;
      ws = undefined;
      registered = false;
      failPending("the Slack hub connection closed");
      scheduleReconnect();
    });
    sock.addEventListener("error", () => {
      /* close follows */
    });
  }

  /** Connect when this is the session the bridge talks to, and drop the connection when it stops being so. */
  const sync = () => {
    if (!enabled) return;
    const isTarget = sessionName() === wanted;
    if (isTarget && stopped) {
      backoff = 2_000;
      connect();
    } else if (!isTarget && !stopped) {
      disconnect();
    }
  };

  const call = (tool: string, args: Record<string, unknown>): Promise<HubMessage> =>
    new Promise((resolve) => {
      if (!ws || !registered) {
        resolve({ type: "result", error: `not connected to the Slack hub (${url}); is this the "${wanted}" session and the bridge up?` });
        return;
      }
      const id = String(nextId++);
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ type: "result", id, error: "the Slack hub didn't answer in time" });
      }, CALL_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
      pending.set(id, { resolve, timer });
      ws.send(JSON.stringify({ type: "call", id, tool, args }));
    });

  return { enabled, sync, disconnect, call, isRegistered: () => registered };
}

export default function (pi: ExtensionAPI) {
  const hub = createSlackHub(pi);

  // Registered unconditionally so the surface is the same on every pod; each is a no-op when the hub isn't set up.
  pi.on("session_start", () => hub.sync());
  pi.on("session_info_changed", () => hub.sync());
  pi.on("session_shutdown", () => hub.disconnect());

  if (!hub.enabled) return;

  pi.registerTool({
    name: "slack",
    label: "slack",
    description:
      "Ed's Slack, through his slack-channel bridge: reply in a thread (posts as Ed, marked as Pi), react, read threads and channels, search, look up channel and user ids.",
    promptSnippet: "Ed's Slack via his bridge: say/react/read/history/search/channel/user",
    parameters: Params,
    async execute(_toolCallId, params) {
      const { action, ...args } = params as { action: string } & Record<string, unknown>;
      const res = await hub.call(action, args);
      const text = res.error ? `error: ${res.error}` : (res.text ?? "");
      return { content: [{ type: "text" as const, text }], details: { action, ok: !res.error } };
    },
  });
}
