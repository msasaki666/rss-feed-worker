import { describe, expect, it } from "vitest";
import worker from "../src/index";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const envWith = (enableHttpRequest: string): Env =>
  ({
    RSS_FEED_WORKER_KV: {},
    DISCORD_WEBHOOK_URL_IT: "",
    DISCORD_WEBHOOK_URL_SCIENCE: "",
    DISCORD_WEBHOOK_URL_NOTEBOOKLM: "",
    ENABLE_HTTP_REQUEST: enableHttpRequest,
    ACCESS_TEAM_DOMAIN: "",
    ACCESS_AUD: "",
    MCP_ALLOW_UNAUTHENTICATED: "true",
  }) as unknown as Env;

describe("ENABLE_HTTP_REQUEST", () => {
  it("reads ENABLE_HTTP_REQUEST from the per-request env and still serves /mcp", async () => {
    if (!worker.fetch) {
      throw new Error("fetch handler is missing");
    }

    const disabled = await worker.fetch(
      new Request("http://localhost/"),
      envWith("false"),
      ctx,
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.text()).toBe("");

    const hint = await worker.fetch(
      new Request("http://localhost/"),
      envWith("true"),
      ctx,
    );
    expect(hint.status).toBe(200);
    const hintBody = await hint.text();
    expect(hintBody).toContain("--test-scheduled");
    expect(hintBody).toContain("/__scheduled");

    const mcp = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
      envWith("true"),
      ctx,
    );
    expect(mcp.status).toBe(200);
    const raw = await mcp.text();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data:"));
    const payload = dataLine?.slice(5).trim() ?? raw;
    const body = JSON.parse(payload) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(body.result.tools.map((tool) => tool.name)).toContain("list_feeds");
  });
});
