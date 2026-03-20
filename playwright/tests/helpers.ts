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

/** Check if embedding-based semantic scoring is enabled (opt-in via env flag). */
export function isEmbeddingsEnabled(): boolean {
  return process.env.ENABLE_EMBEDDINGS === "true" || process.env.ENABLE_EMBEDDINGS === "1";
}

/**
 * Check if NLI-style model-based evaluation is enabled (opt-in via env flag).
 * When enabled, NLI is the primary semantic signal (replaces Jaccard).
 * Embedding becomes redundant (NLI subsumes it).
 * Judge is called selectively via risk-gating (~20% of tests).
 * Cost: 1 API call per test (NLI) + ~0.2 extra (risk-gated judge).
 */
export function isNliEnabled(): boolean {
  return process.env.ENABLE_NLI === "true" || process.env.ENABLE_NLI === "1";
}

/**
 * Configurable NLI contradiction threshold.
 * NLI contradiction with confidence >= this value → hard fail.
 * Below this → NLI feeds into weighted score as effectiveSemantic = 0.
 *
 * Default: 0.70. Tune via calibration data:
 *   - If you see false-positive contradictions, raise it.
 *   - If real contradictions slip through, lower it.
 */
export function getNliContradictionThreshold(): number {
  const val = parseFloat(process.env.NLI_CONTRADICTION_THRESHOLD ?? "");
  return isFinite(val) && val >= 0 && val <= 1 ? val : 0.70;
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
  private _totalRetries = 0;
  private _recoveredByRetry = 0;
  private _judgeUpgrades = 0;
  private _judgeVetos = 0;
  // NLI calibration data — tracks verdict distribution, confidence bands,
  // and judge agreement to enable threshold tuning over time.
  private _nliVerdicts: Array<{ verdict: string; confidence: number; judgeAgrees?: boolean; finalPassed: boolean }> = [];
  // NLI audit trail — per-test decision record for risk-gated dual signal observability.
  private _nliAudit: Array<{ verdict: string; confidence: number; judgeUsed: boolean; judgeAgreed?: boolean; finalPassed: boolean }> = [];
  // Judge impact — how often the judge actually changed the final outcome
  private _judgeImpactCount = 0;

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

  /** Record that a test-level retry was attempted. */
  logRetry(): void {
    this._totalRetries++;
  }

  /** Record that a retry recovered a failing test. */
  logRetryRecovery(): void {
    this._recoveredByRetry++;
  }

  /** Track when judge upgrades a borderline failure. */
  logJudgeUpgrade(): void {
    this._judgeUpgrades++;
  }

  /** Track when judge vetos a borderline pass. */
  logJudgeVeto(): void {
    this._judgeVetos++;
  }

  /** Log an NLI evaluation result for calibration tracking. */
  logNliResult(verdict: string, confidence: number, judgeAgrees?: boolean, finalPassed?: boolean): void {
    this._nliVerdicts.push({ verdict, confidence, judgeAgrees, finalPassed: finalPassed ?? false });
  }

  /**
   * Log an NLI audit record — one per test where NLI was active.
   * Captures the full decision path: NLI verdict, whether judge was
   * invoked (risk-gated), whether they agreed, and the final outcome.
   */
  logNliAudit(verdict: string, confidence: number, judgeUsed: boolean, judgeAgreed: boolean | undefined, finalPassed: boolean): void {
    this._nliAudit.push({ verdict, confidence, judgeUsed, judgeAgreed, finalPassed });
  }

  /** Track when the judge actually changed the pass/fail outcome. */
  logJudgeImpact(): void {
    this._judgeImpactCount++;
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

    const scores = this.results.map(r => r.score);
    const scoreStats = scores.length > 0 ? {
      p25: percentile(scores, 25),
      median: percentile(scores, 50),
      p75: percentile(scores, 75),
      buckets: scoreBuckets(scores),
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
      retryStats: {
        totalRetries: this._totalRetries,
        recoveredByRetry: this._recoveredByRetry,
      },
      judgeStats: {
        upgrades: this._judgeUpgrades,
        vetos: this._judgeVetos,
      },
      nliCalibration: this._nliVerdicts.length > 0 ? (() => {
        const entails = this._nliVerdicts.filter(v => v.verdict === "entailment");
        const contras = this._nliVerdicts.filter(v => v.verdict === "contradiction");
        const neutrals = this._nliVerdicts.filter(v => v.verdict === "neutral");
        return {
          total: this._nliVerdicts.length,
          verdicts: { entailment: entails.length, contradiction: contras.length, neutral: neutrals.length },
          avgConfidence: {
            entailment: entails.length > 0 ? entails.reduce((s, v) => s + v.confidence, 0) / entails.length : 0,
            contradiction: contras.length > 0 ? contras.reduce((s, v) => s + v.confidence, 0) / contras.length : 0,
            neutral: neutrals.length > 0 ? neutrals.reduce((s, v) => s + v.confidence, 0) / neutrals.length : 0,
          },
          // Track how often NLI contradictions end up passing (threshold too high?)
          contradictionsThatPassed: contras.filter(v => v.finalPassed).length,
          // Track how often NLI entailments end up failing (other signals overriding?)
          entailmentsThatFailed: entails.filter(v => !v.finalPassed).length,
        };
      })() : null,
      nliAudit: this._nliAudit.length > 0 ? (() => {
        const total = this._nliAudit.length;
        const judgeUsedCount = this._nliAudit.filter(a => a.judgeUsed).length;
        const judgeRecords = this._nliAudit.filter(a => a.judgeUsed && a.judgeAgreed !== undefined);
        const judgeDisagreed = judgeRecords.filter(a => !a.judgeAgreed).length;
        return {
          total,
          judgeTriggered: judgeUsedCount,
          judgeRate: judgeUsedCount / total,
          disagreements: judgeDisagreed,
          disagreementRate: judgeRecords.length > 0 ? judgeDisagreed / judgeRecords.length : 0,
          judgeImpactCount: this._judgeImpactCount,
          judgeImpactRate: judgeUsedCount > 0 ? this._judgeImpactCount / judgeUsedCount : 0,
        };
      })() : null,
      scoreDistribution: scoreStats,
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

      // Score distribution — is the scoring system stable?
      if (snap.scoreDistribution) {
        const sd = snap.scoreDistribution;
        console.log(`\n  Score distribution: p25=${sd.p25.toFixed(2)} median=${sd.median.toFixed(2)} p75=${sd.p75.toFixed(2)}`);
        const bk = Object.entries(sd.buckets).map(([k, v]) => `${k}:${v}`).join("  ");
        console.log(`    Buckets: ${bk}`);
      }

      // Per-category breakdown
      const categories = [...new Set(this.results.map((r) => r.category))];
      console.log("");

      for (const cat of categories) {
        const catResults = this.results.filter((r) => r.category === cat);
        const catPassed = catResults.filter((r) => r.passed).length;
        const catScores = catResults.map((r) => r.score);
        const catAvgScore = catScores.reduce((s, v) => s + v, 0) / catScores.length;
        const catMedian = percentile(catScores, 50);
        const status = catPassed === catResults.length ? "PASS" : "FAIL";
        console.log(
          `  [${status}] ${cat}: ${catPassed}/${catResults.length} (avg: ${catAvgScore.toFixed(2)}, median: ${catMedian.toFixed(2)})`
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

      // Retry stats — visibility into flakiness
      if (this._totalRetries > 0) {
        const retryRate = snap.total > 0 ? this._totalRetries / snap.total : 0;
        console.log(`\n  Retries: ${this._totalRetries} attempted, ${this._recoveredByRetry} recovered (${pct(retryRate)} retry rate)`);
        if (retryRate > 0.2) {
          console.log(`  >>> HIGH RETRY RATE (${pct(retryRate)}) — investigate systemic flakiness <<<`);
        }
      }

      // Judge override visibility + drift control
      if (this._judgeUpgrades > 0 || this._judgeVetos > 0) {
        const totalOverrides = this._judgeUpgrades + this._judgeVetos;
        const overrideRate = snap.total > 0 ? totalOverrides / snap.total : 0;
        console.log(`\n  Judge overrides: ${this._judgeUpgrades} upgrades, ${this._judgeVetos} vetos (${pct(overrideRate)} of tests)`);
        if (overrideRate > 0.2) {
          console.log(`  >>> JUDGE DRIFT WARNING: overrides exceed 20% — evaluator and judge are diverging <<<`);
          console.log(`  >>> Action: review judge-overruled cases, recalibrate weights or threshold <<<`);
        }
        if (this._judgeUpgrades > 0 && snap.total > 0 && this._judgeUpgrades / snap.total > 0.15) {
          console.log(`  >>> JUDGE LENIENCY: ${this._judgeUpgrades} upgrades (${pct(this._judgeUpgrades / snap.total)}) — rule-based eval may be too strict <<<`);
        }
      }

      // NLI calibration data — enables threshold tuning
      if (snap.nliCalibration) {
        const nc = snap.nliCalibration;
        console.log(`\n  NLI calibration (${nc.total} evaluations):`);
        console.log(`    Verdicts: entailment=${nc.verdicts.entailment} contradiction=${nc.verdicts.contradiction} neutral=${nc.verdicts.neutral}`);
        console.log(`    Avg confidence: entail=${(nc.avgConfidence.entailment * 100).toFixed(0)}% contra=${(nc.avgConfidence.contradiction * 100).toFixed(0)}% neutral=${(nc.avgConfidence.neutral * 100).toFixed(0)}%`);
        if (nc.contradictionsThatPassed > 0) {
          console.log(`    !! ${nc.contradictionsThatPassed} contradiction(s) ended up passing — consider lowering NLI_CONTRADICTION_THRESHOLD`);
        }
        if (nc.entailmentsThatFailed > 0) {
          console.log(`    !! ${nc.entailmentsThatFailed} entailment(s) ended up failing — other rule-based signals may be too strict`);
        }
      }

      // NLI audit — risk-gated dual signal observability
      if (snap.nliAudit) {
        const na = snap.nliAudit;
        console.log(`\n  NLI risk-gated audit (${na.total} tests):`);
        console.log(`    Judge triggered: ${na.judgeTriggered}/${na.total} (${(na.judgeRate * 100).toFixed(0)}% — target ~20%)`);
        if (na.disagreements > 0) {
          console.log(`    Judge disagreements: ${na.disagreements} (${(na.disagreementRate * 100).toFixed(0)}% of judge calls)`);
          if (na.disagreementRate > 0.25) {
            console.log(`    >>> SERIOUS: disagreement rate exceeds 25% — NLI and judge are fundamentally misaligned <<<`);
          } else if (na.disagreementRate > 0.15) {
            console.log(`    >>> WARNING: disagreement rate exceeds 15% — review calibration <<<`);
          }
        }
        if (na.judgeImpactCount > 0) {
          console.log(`    Judge changed outcome: ${na.judgeImpactCount} (${(na.judgeImpactRate * 100).toFixed(0)}% of judge calls)`);
        }
        if (na.judgeRate > 0.4) {
          console.log(`    >>> HIGH JUDGE TRIGGER RATE — risk flags may be too sensitive, review thresholds <<<`);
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

/** Bucket scores into ranges for distribution analysis. */
function scoreBuckets(scores: number[]): Record<string, number> {
  const buckets: Record<string, number> = {
    "0.0-0.3": 0, "0.3-0.5": 0, "0.5-0.7": 0, "0.7-0.85": 0, "0.85-1.0": 0,
  };
  for (const s of scores) {
    if (s < 0.3) buckets["0.0-0.3"]++;
    else if (s < 0.5) buckets["0.3-0.5"]++;
    else if (s < 0.7) buckets["0.5-0.7"]++;
    else if (s < 0.85) buckets["0.7-0.85"]++;
    else buckets["0.85-1.0"]++;
  }
  return buckets;
}

/** Singleton summary instance — import and use across all spec files. */
export const summary = new TestSummary();
