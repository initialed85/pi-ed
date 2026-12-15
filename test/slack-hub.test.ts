import { describe, expect, it } from "vitest";

import { createFakePi } from "./harness.ts";
import slackHub, { createSlackHub } from "../extensions/slack-hub.ts";

/** A stand-in for the global WebSocket: records what is sent and lets the test play the hub. */
class FakeSocket {
  static last: FakeSocket | undefined;
  static count = 0;
  sent: any[] = [];
  closed = false;
  private listeners = new Map<string, ((ev: any) => void)[]>();
  constructor(public url: string) {
    FakeSocket.last = this;
    FakeSocket.count++;
  }
  addEventListener(type: string, cb: (ev: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.fire("close", {});
  }
  fire(type: string, ev: any) {
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }
  hub(msg: unknown) {
    this.fire("message", { data: JSON.stringify(msg) });
  }
}

function setup(session: string | undefined) {
  FakeSocket.last = undefined;
  FakeSocket.count = 0;
  const pi = createFakePi();
  pi.setSessionName(session);
  const hub = createSlackHub(pi as any, { url: "ws://hub/agent", token: "s3cret", WebSocketImpl: FakeSocket as any });
  return { pi, hub };
}

describe("slack-hub", () => {
  it("is inert without a hub URL and token: no tool, no socket", () => {
    const env = { ...process.env };
    delete process.env.PI_SLACK_HUB_URL;
    delete process.env.PI_SLACK_HUB_TOKEN;
    try {
      const pi = createFakePi();
      slackHub(pi as any);
      expect(pi.tools.has("slack")).toBe(false);
      expect(createSlackHub(pi as any).enabled).toBe(false);
    } finally {
      process.env = env;
    }
  });

  it("registers the slack tool when configured", () => {
    const env = { ...process.env };
    process.env.PI_SLACK_HUB_URL = "ws://hub/agent";
    process.env.PI_SLACK_HUB_TOKEN = "t";
    try {
      const pi = createFakePi();
      slackHub(pi as any);
      expect(pi.tools.has("slack")).toBe(true);
    } finally {
      process.env = env;
    }
  });

  it("connects only for the slack session, and follows a rename", () => {
    const { pi, hub } = setup("something-else");
    hub.sync();
    expect(FakeSocket.count).toBe(0);

    pi.setSessionName("slack");
    hub.sync();
    expect(FakeSocket.count).toBe(1);
    const sock = FakeSocket.last!;
    sock.fire("open", {});
    expect(sock.sent[0]).toEqual({ type: "register", kind: "pi", name: "slack", token: "s3cret" });

    pi.setSessionName("renamed");
    hub.sync();
    expect(sock.closed).toBe(true);
    hub.disconnect();
  });

  it("injects requests as a triggered follow-up message", () => {
    const { pi, hub } = setup("slack");
    hub.sync();
    const sock = FakeSocket.last!;
    sock.fire("open", {});
    sock.hub({ type: "registered", kind: "pi", name: "slack" });
    sock.hub({ type: "request", id: "r1", text: "Ed tagged you: look at this", meta: { channel: "C1", ts: "1.2" } });
    expect(pi.sentMessages).toHaveLength(1);
    const { message, options } = pi.sentMessages[0] as any;
    expect(message.customType).toBe("slack-request");
    expect(message.content).toBe("Ed tagged you: look at this");
    expect(message.details).toMatchObject({ id: "r1", channel: "C1", ts: "1.2" });
    expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    hub.disconnect();
  });

  it("round-trips tool calls, and fails them cleanly when not connected", async () => {
    const { hub } = setup("slack");
    expect((await hub.call("say", {})).error).toMatch(/not connected/);

    hub.sync();
    const sock = FakeSocket.last!;
    sock.fire("open", {});
    sock.hub({ type: "registered" });
    const p = hub.call("say", { channel: "C1", thread_ts: "1.2", text: "hi" });
    const sent = sock.sent.at(-1);
    expect(sent).toMatchObject({ type: "call", tool: "say", args: { channel: "C1", thread_ts: "1.2", text: "hi" } });
    sock.hub({ type: "result", id: sent.id, text: "sent 1.3" });
    expect((await p).text).toBe("sent 1.3");

    const pending = hub.call("read", { channel: "C1", ts: "1.2" });
    sock.close();
    expect((await pending).error).toMatch(/closed/);
    hub.disconnect();
  });
});
