import { defineConfig } from "@playwright/test";

/**
 * AI Evaluation Suite — Playwright Config
 *
 * Targets any OpenAI-compatible chat API.
 * Default: GitHub Models (free with GitHub Copilot license).
 *
 * env vars:
 *   CHAT_API_BASE_URL   — override to test your own chat service
 *   GITHUB_TOKEN        — auth token for the API
 *   ENABLE_LLM_JUDGE    — set to "true" to enable LLM-as-judge evaluator
 *                          (adds API cost; disabled by default)
 *   ENABLE_RETRY        — set to "true" to retry on 429/5xx errors
 *                          (2 retries with exponential backoff; disabled by default)
 */
export default defineConfig({
  testDir: "./tests",
  timeout: 60_000, // AI responses can be slow
  retries: 0, // No retries — we want to see real failures
  workers: 1, // Sequential — avoids rate limits on free-tier APIs
  reporter: [["html", { open: "never" }], ["list"]],
  use: {
    baseURL: process.env.CHAT_API_BASE_URL || "https://models.inference.ai.azure.com",
    extraHTTPHeaders: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GITHUB_TOKEN || ""}`,
    },
  },
});
