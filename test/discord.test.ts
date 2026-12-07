import { afterEach, describe, expect, it, vi } from "vitest";
import { sendDiscordWebhook } from "../src/discord";

const rateLimitResponse = (retryAfter: number) => {
  return new Response(
    JSON.stringify({
      message: "rate limit",
      retry_after: retryAfter,
      global: false,
    }),
    { status: 429, headers: { "Content-Type": "application/json" } },
  );
};

describe("sendDiscordWebhook", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("waits for Discord retry_after before retrying and leaves no dangling timers", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(rateLimitResponse(5))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const promise = sendDiscordWebhook("https://discord.example", "hi");

    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not add extra p-retry backoff on top of short retry_after", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(rateLimitResponse(0.25))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const promise = sendDiscordWebhook("https://discord.example", "hi");

    await vi.advanceTimersByTimeAsync(249);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back to Retry-After header when a 429 response is not JSON", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("Too Many Requests", {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "Retry-After": "2" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const promise = sendDiscordWebhook("https://discord.example", "hi");

    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const res = await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects without waiting an extra delay after exhausting retries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => rateLimitResponse(3));

    const promise = sendDiscordWebhook("https://discord.example", "hi");
    const caught = promise.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(9000);
    const error = await caught;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("rate limit");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("throws AbortError on 404 without retrying", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, { status: 404, statusText: "Not Found" }),
      );
    await expect(
      sendDiscordWebhook("https://discord.example", "hi"),
    ).rejects.toThrow("Not Found");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
