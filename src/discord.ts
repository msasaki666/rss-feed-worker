import pRetry, { AbortError, type RetryContext } from "p-retry";

const MAX_RETRY_AFTER_MS = 60_000;

class DiscordRateLimitExceededError extends Error {
  retryAfterMs: number;
  global: boolean;
  code?: number;

  constructor(
    message: string,
    retryAfterMs: number,
    global: boolean,
    code?: number,
  ) {
    super(message);
    this.name = "DiscordRateLimitExceededError";
    Object.setPrototypeOf(this, new.target.prototype);
    this.retryAfterMs = retryAfterMs;
    this.global = global;
    this.code = code;
  }
}

interface DiscordRateLimitExceededErrorBody {
  message?: string;
  retry_after?: number;
  global?: boolean;
  code?: number;
}

const toRetryAfterMs = (seconds: unknown): number | null => {
  const numeric = typeof seconds === "string" ? Number(seconds) : seconds;
  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return Math.min(Math.ceil(numeric * 1000), MAX_RETRY_AFTER_MS);
};

const parseRateLimit = async (
  res: Response,
): Promise<DiscordRateLimitExceededError> => {
  const headerMs = toRetryAfterMs(res.headers.get("retry-after"));
  try {
    const body = await res.json<DiscordRateLimitExceededErrorBody>();
    const bodyMs = toRetryAfterMs(body.retry_after);
    return new DiscordRateLimitExceededError(
      body.message ?? "Discord rate limit exceeded",
      bodyMs ?? headerMs ?? 0,
      Boolean(body.global),
      body.code,
    );
  } catch {
    return new DiscordRateLimitExceededError(
      res.statusText || "Discord rate limit exceeded",
      headerMs ?? 0,
      false,
    );
  }
};

const wait = (ms: number): Promise<void> => {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

export const sendDiscordWebhook = async (
  webhookUrl: string,
  content: string,
): Promise<Response> => {
  const request = async () => {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content,
      }),
    });

    if (res.status === 404) {
      throw new AbortError(res.statusText);
    }
    if (res.status === 429) {
      throw await parseRateLimit(res);
    }
    return res;
  };

  const shouldRetry = async ({ error }: RetryContext): Promise<boolean> => {
    if (error instanceof DiscordRateLimitExceededError) {
      console.log(
        `Discord rate limit exceeded. Retrying after ${error.retryAfterMs}ms...`,
      );
      await wait(error.retryAfterMs);
      return true;
    }
    return false;
  };

  return pRetry(request, {
    retries: 3,
    minTimeout: 0,
    shouldRetry,
  });
};
