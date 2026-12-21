interface WorkerSecretsEnv {
  /**
   * 初回移行用のレガシー Discord Webhook URL（IT 向け）。
   * KV（`feed:v1:webhooks`）への移行完了後は削除してよい。
   */
  DISCORD_WEBHOOK_URL_IT?: string;
  /**
   * 初回移行用のレガシー Discord Webhook URL（Science 向け）。
   * KV（`feed:v1:webhooks`）への移行完了後は削除してよい。
   */
  DISCORD_WEBHOOK_URL_SCIENCE?: string;
  /** 新着記事の URL 一覧をまとめて送る Discord Webhook URL（任意）。 */
  DISCORD_WEBHOOK_URL_NOTEBOOKLM?: string;
  /**
   * `https://<team>.cloudflareaccess.com`。`ACCESS_AUD` と両方未設定のとき、
   * `/mcp` は `MCP_ALLOW_UNAUTHENTICATED="true"` の場合を除き HTTP 403 で拒否される。
   */
  ACCESS_TEAM_DOMAIN?: string;
  /** Access アプリケーションの Application Audience (AUD) タグ。 */
  ACCESS_AUD?: string;
  /**
   * `"true"` のときだけ、Access 未設定のローカル開発で `/mcp` の JWT 検証を省略する。
   * 本番には設定しない。Access の設定がある場合は無視され、JWT 検証が優先される。
   */
  MCP_ALLOW_UNAUTHENTICATED?: string;
}

declare namespace Cloudflare {
  interface Env extends WorkerSecretsEnv {}
}

interface Env extends WorkerSecretsEnv {}
