import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import rooterRoute, { ROOTER_ROUTE_LOG, rooterRouteRow } from "../extensions/rooter-route.ts";
import { createContext, createFakePi } from "./harness.ts";

describe("rooter route telemetry", () => {
  it("persists backend headers for successive calls without sending anything", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-ed-rooter-route-"));
    const pi = createFakePi();
    rooterRoute(pi as any);
    const { context } = createContext({ cwd, sessionId: "session-join-key" });

    await pi.emit(
      "after_provider_response",
      {
        status: 200,
        headers: {
          "X-Rooter-Backend": "strata",
          "X-Rooter-Request-Id": "boot/1",
          "X-Rooter-Route": "gen",
        },
      },
      context,
    );
    await pi.emit(
      "after_provider_response",
      {
        status: 200,
        headers: {
          "x-rooter-backend": "strata",
          "x-rooter-request-id": "boot/2",
          "x-rooter-route": "rebind",
        },
      },
      context,
    );

    const rows = (await readFile(join(cwd, ROOTER_ROUTE_LOG), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ sessionId: "session-join-key", status: 200, backend: "strata", requestId: "boot/1", route: "gen", catalyst: null });
    expect(rows[1]).toMatchObject({ sessionId: "session-join-key", status: 200, backend: "strata", requestId: "boot/2", route: "rebind" });
    expect(typeof rows[0].ts).toBe("string");
    // Header names arrive as the provider sent them, and the log must not grow one field per casing.
    expect(Object.keys(rows[0]).sort()).toEqual(["backend", "catalyst", "requestId", "route", "sessionId", "status", "ts"]);
    expect(pi.sentMessages).toHaveLength(0);
    expect(pi.sentUserMessages).toHaveLength(0);
    expect(pi.calls.filter(({ name }) => name === "on:after_provider_response")).toHaveLength(1);
  });

  it("records absent headers as null instead of inventing a route", () => {
    const row = rooterRouteRow({ status: 503, headers: {} }, "session-without-rooter", null, new Date("2026-11-29T03:00:00.000Z"));
    expect(row).toEqual({
      ts: "2026-11-29T03:00:00.000Z",
      sessionId: "session-without-rooter",
      status: 503,
      backend: null,
      requestId: null,
      route: null,
      catalyst: null,
    });
  });

  it("records what opened the turn beside the route, and nothing that could be prompt text", async () => {
    const pi = createFakePi();
    rooterRoute(pi as any);
    const cwd = await mkdtemp(join(tmpdir(), "pi-ed-rooter-catalyst-"));
    const { context } = createContext({
      cwd,
      sessionId: "session-labelled",
      branch: [
        {
          type: "message",
          timestamp: "2026-11-29T05:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "[pi-chat:ab12cd] the exact words Ed typed" }] },
        },
      ],
    });

    await pi.emit("after_provider_response", { status: 200, headers: { "x-rooter-backend": "sushi" } }, context);

    const text = await readFile(join(cwd, ROOTER_ROUTE_LOG), "utf8");
    const [row] = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(row).toMatchObject({ catalyst: "chat", backend: "sushi" });
    expect(text).not.toContain("the exact words Ed typed");
    expect(text).not.toContain("ab12cd");
  });

  it("sends nothing to the model and changes no request", async () => {
    const pi = createFakePi();
    rooterRoute(pi as any);
    const { context } = createContext({
      cwd: await mkdtemp(join(tmpdir(), "pi-ed-rooter-quiet-")),
      branch: [{ type: "message", timestamp: "2026-11-29T05:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "ship it" }] } }],
    });

    await pi.emit("after_provider_response", { status: 200, headers: { "x-rooter-backend": "sushi" } }, context);

    expect(pi.sentMessages).toHaveLength(0);
    expect(pi.sentUserMessages).toHaveLength(0);
    expect(pi.calls.filter(({ name }) => name === "modelRegistry.complete")).toHaveLength(0);
  });
});
