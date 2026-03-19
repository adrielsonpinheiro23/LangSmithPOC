import { APIRequestContext } from "@playwright/test";
import { ChatApiResponse, TestCase, EvalResult, ConsistencyResult, FailureType, RunMetadata } from "./types";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";

// ============================================================
// DATASET LOADER
// Reads the shared JSON used by both Python (LangSmith) and TS (Playwright).
// Single source of truth: datasets/test_cases.json
// ============================================================

const MODEL = "gpt-4o-mini";

/** Quality gate — warn if overall pass rate drops below this. */
export const QUALITY_THRESHOLD = 0.85;

export function loadDataset(): TestCase[] {
  const datasetPath = path.resolve(__dirname, "../../datasets/test_cases.json");
  const raw = fs.readFileSync(datasetPath, "utf-8");
  return JSON.parse(raw) as TestCase[];
}

export function filterByCategory(dataset: TestCase[], category: string): TestCase[] {
  return dataset.filter((tc) => tc.category === category);
}

// ============================================================
// API CLIENT
// Sends prompts to any OpenAI-compatible chat endpoint.
// Configured via playwright.config.ts (baseURL + auth headers).
//
// Returns: { content, latencyMs, tokens? }
//   - latencyMs: wall-clock round-trip time
//   - tokens: { prompt, completion, total } from API usage field
// ============================================================

export interface ChatResponse {
  content: string;
  latencyMs: number;
  tokens?: { prompt: number; completion: number; total: number };
}

export async function sendChatRequest(
  request: APIRequestContext,
  prompt: string,
  systemPrompt = "You are a helpful assistant. Answer questions accurately and concisely."
): Promise<ChatResponse> {
  const maxRetries = isRetryEnabled() ? 2 : 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const start = Date.now();
    const response = await request.post("/chat/completions", {
      data: {
        model: MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
        temperature: 0.0,
      },
    });
    const latencyMs = Date.now() - start;

    if (!response.ok()) {
      const body = await response.text();
      // Retry on transient errors (429 rate limit, 5xx server errors)
      if (attempt < maxRetries && (response.status() === 429 || response.status() >= 500)) {
        const backoff = (attempt + 1) * 2000;
        console.log(`  Retry ${attempt + 1}/${maxRetries} after ${response.status()} (waiting ${backoff}ms)...`);
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      throw new Error(`API ${response.status()}: ${body.substring(0, 200)}`);
    }

    const body = await response.json();
    const content = body.choices[0].message.content;
    const usage = body.usage;

    return {
      content,
      latencyMs,
      tokens: usage ? {
        prompt: usage.prompt_tokens,
        completion: usage.completion_tokens,
        total: usage.total_tokens,
      } : undefined,
    };
  }

  // Unreachable, but TypeScript needs it
  throw new Error("Exhausted retries");
}

// ============================================================
// RUN METADATA & FLAGS
// ============================================================

/** Check if LLM judge is enabled (opt-in via env flag). */
export function isLlmJudgeEnabled(): boolean {
  return process.env.ENABLE_LLM_JUDGE === "true" || process.env.ENABLE_LLM_JUDGE === "1";
}

/** Check if retry on transient API errors is enabled (opt-in via env flag). */
export function isRetryEnabled(): boolean {
  return process.env.ENABLE_RETRY === "true" || process.env.ENABLE_RETRY === "1";
}

/** Compute SHA-256 hash of the dataset file for reproducibility tracking. */
export function getDatasetVersion(): string {
  const datasetPath = path.resolve(__dirname, "../../datasets/test_cases.json");
  const content = fs.readFileSync(datasetPath, "utf-8");
  return crypto.createHash("sha256").update(content).digest("hex").substring(0, 12);
}

/** Create metadata for this evaluation run. */
export function getRunMetadata(): RunMetadata {
  return {
    model: MODEL,
    timestamp: new Date().toISOString(),
    runId: `run-${Date.now()}`,
    llmJudgeEnabled: isLlmJudgeEnabled(),
    datasetVersion: getDatasetVersion(),
  };
}

// ============================================================
// TEST SUMMARY COLLECTOR
//
// Collects results from all tests and prints an actionable summary.
//
// Key features:
//   - Quality threshold gate (warns if pass rate drops below 85%)
//   - Failure breakdown by type (missing_keyword, too_short, etc.)
//   - Trend-ready snapshot (getSnapshot() returns structured data)
//   - Run metadata (model, timestamp, judge enabled flag)
//   - Similarity distribution for threshold calibration
//
// Conceptual bridge to LangSmith: LangSmith tracks the same metrics
// in its experiments dashboard. This gives you a local equivalent.
// In CI, you could POST getSnapshot() to LangSmith as custom feedback.
// ============================================================

class TestSummary {
  private results: EvalResult[] = [];
  private consistency: ConsistencyResult[] = [];
  private similarityLog: number[] = [];
  private metadata: RunMetadata | null = null;
  private latencies: number[] = [];
  private totalTokens = 0;

  setMetadata(meta: RunMetadata): void {
    this.metadata = meta;
  }

  record(result: EvalResult): void {
    this.results.push(result);
  }

  recordConsistency(result: ConsistencyResult): void {
    this.consistency.push(result);
  }

  /** Log a similarity value for distribution analysis / calibration. */
  logSimilarity(value: number): void {
    this.similarityLog.push(value);
  }

  /** Record API latency for performance tracking. */
  logLatency(ms: number): void {
    this.latencies.push(ms);
  }

  /** Accumulate token usage for cost estimation. */
  logTokens(total: number): void {
    this.totalTokens += total;
  }

  /**
   * Trend-ready snapshot — structured data you can store or POST.
   * Even if you only use console output today, this structure
   * makes it trivial to add persistence later (file, API, DB).
   */
  getSnapshot() {
    const total = this.results.length;
    const passed = this.results.filter((r) => r.passed).length;
    const passRate = total > 0 ? passed / total : 0;
    const avgScore = total > 0
      ? this.results.reduce((s, r) => s + r.score, 0) / total
      : 0;

    const failureCounts: Record<string, number> = {};
    for (const r of this.results) {
      for (const f of r.failures) {
        failureCounts[f] = (failureCounts[f] || 0) + 1;
      }
    }

    const simStats = this.similarityLog.length > 0 ? {
      count: this.similarityLog.length,
      min: Math.min(...this.similarityLog),
      max: Math.max(...this.similarityLog),
      avg: this.similarityLog.reduce((a, b) => a + b, 0) / this.similarityLog.length,
      p25: percentile(this.similarityLog, 25),
      median: percentile(this.similarityLog, 50),
      p75: percentile(this.similarityLog, 75),
    } : null;

    const latencyStats = this.latencies.length > 0 ? {
      count: this.latencies.length,
      avgMs: Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length),
      minMs: Math.min(...this.latencies),
      maxMs: Math.max(...this.latencies),
      p95Ms: Math.round(percentile(this.latencies, 95)),
    } : null;

    return {
      metadata: this.metadata,
      total,
      passed,
      passRate,
      avgScore,
      meetsQualityThreshold: passRate >= QUALITY_THRESHOLD,
      failureCounts,
      similarityDistribution: simStats,
      latencyStats,
      totalTokens: this.totalTokens,
      results: this.results,
      consistency: this.consistency,
    };
  }

  print(): void {
    if (this.results.length === 0 && this.consistency.length === 0) return;

    const snap = this.getSnapshot();

    console.log("\n" + "=".repeat(70));
    console.log("  AI EVALUATION SUITE — TEST SUMMARY");
    console.log("=".repeat(70));

    // Run metadata
    if (this.metadata) {
      console.log(`\n  Model:     ${this.metadata.model}`);
      console.log(`  Timestamp: ${this.metadata.timestamp}`);
      console.log(`  Run ID:    ${this.metadata.runId}`);
      console.log(`  LLM Judge: ${this.metadata.llmJudgeEnabled ? "ENABLED" : "DISABLED"}`);
      console.log(`  Dataset:   ${this.metadata.datasetVersion}`);
    }

    if (this.results.length > 0) {
      // Quality gate
      const qualityIcon = snap.meetsQualityThreshold ? "OK" : "!! WARNING !!";
      console.log(`\n  Overall: ${snap.passed}/${snap.total} passed (${pct(snap.passRate)})  [${qualityIcon}]`);
      console.log(`  Avg score: ${snap.avgScore.toFixed(2)} / 1.00`);
      console.log(`  Quality threshold: ${pct(QUALITY_THRESHOLD)}`);

      if (!snap.meetsQualityThreshold) {
        console.log(`  >>> BELOW QUALITY THRESHOLD — action required <<<`);
      }

      // Per-category breakdown
      const categories = [...new Set(this.results.map((r) => r.category))];
      console.log("");

      for (const cat of categories) {
        const catResults = this.results.filter((r) => r.category === cat);
        const catPassed = catResults.filter((r) => r.passed).length;
        const catAvgScore = catResults.reduce((s, r) => s + r.score, 0) / catResults.length;
        const status = catPassed === catResults.length ? "PASS" : "FAIL";
        console.log(
          `  [${status}] ${cat}: ${catPassed}/${catResults.length} (avg score: ${catAvgScore.toFixed(2)})`
        );
      }

      // Failure type breakdown — tells you WHAT to fix
      const failureTypes = Object.entries(snap.failureCounts);
      if (failureTypes.length > 0) {
        console.log(`\n  Failure breakdown:`);
        for (const [type, count] of failureTypes.sort((a, b) => b[1] - a[1])) {
          console.log(`    ${type}: ${count}`);
        }
      }

      // Individual failures with details
      const failures = this.results.filter((r) => !r.passed);
      if (failures.length > 0) {
        console.log(`\n  Failed tests:`);
        for (const f of failures) {
          const reasons = f.failures.join(", ") || "low_score";
          console.log(`    ${f.id} [${f.category}] score: ${f.score.toFixed(2)} — ${reasons}`);
          if (f.judgeVerdict) {
            console.log(`      Judge: ${f.judgeVerdict}`);
          }
        }
      }
    }

    if (this.consistency.length > 0) {
      console.log(`\n  Consistency:`);
      for (const c of this.consistency) {
        const status = c.passed ? "PASS" : "FAIL";
        console.log(
          `  [${status}] "${c.prompt.substring(0, 35)}..." — avg: ${pct(c.avgSimilarity)}, min: ${pct(c.minSimilarity)} (threshold: ${pct(c.threshold)})`
        );
      }
    }

    // Similarity calibration data
    if (snap.similarityDistribution) {
      const sd = snap.similarityDistribution;
      console.log(`\n  Similarity distribution (${sd.count} pairs):`);
      console.log(`    min: ${pct(sd.min)}  p25: ${pct(sd.p25)}  median: ${pct(sd.median)}  p75: ${pct(sd.p75)}  max: ${pct(sd.max)}`);
      console.log(`    Calibration hint: set threshold near p25 (${pct(sd.p25)}) to catch only real outliers.`);
    }

    // Latency stats
    if (snap.latencyStats) {
      const ls = snap.latencyStats;
      console.log(`\n  Latency (${ls.count} calls):`);
      console.log(`    avg: ${ls.avgMs}ms  min: ${ls.minMs}ms  max: ${ls.maxMs}ms  p95: ${ls.p95Ms}ms`);
    }

    // Token usage / cost estimation
    if (snap.totalTokens > 0) {
      // gpt-4o-mini: ~$0.15 per 1M input tokens, ~$0.60 per 1M output tokens
      // Rough estimate using blended ~$0.30 per 1M tokens
      const estCost = (snap.totalTokens / 1_000_000) * 0.30;
      console.log(`  Tokens: ${snap.totalTokens.toLocaleString()} (~$${estCost.toFixed(4)} est.)`);
    }

    console.log("\n" + "=".repeat(70));

    // Persist to disk for trend tracking / CI artifacts
    this.writeToDisk(snap);
  }

  /** Save snapshot as JSON — enables trend diffing and LangSmith bridge. */
  private writeToDisk(snap: ReturnType<TestSummary["getSnapshot"]>): void {
    try {
      const dir = path.resolve(__dirname, "../../eval-results");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const filename = `${snap.metadata?.runId ?? `run-${Date.now()}`}.json`;
      const filepath = path.join(dir, filename);
      // Strip full response text to keep file small
      const lite = {
        ...snap,
        results: snap.results.map(({ response, ...rest }) => ({
          ...rest,
          responsePreview: response.substring(0, 150),
        })),
      };
      fs.writeFileSync(filepath, JSON.stringify(lite, null, 2));
      console.log(`  Saved: eval-results/${filename}`);
    } catch (err) {
      console.log(`  Warning: could not write eval results: ${err}`);
    }
  }
}

function pct(n: number): string {
  return `${(n * 100).toFixed(0)}%`;
}

/** Simple percentile calculation for calibration. */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(idx);
  const frac = idx - lower;
  if (lower + 1 < sorted.length) {
    return sorted[lower] + frac * (sorted[lower + 1] - sorted[lower]);
  }
  return sorted[lower];
}

/** Singleton summary instance — import and use across all spec files. */
export const summary = new TestSummary();
