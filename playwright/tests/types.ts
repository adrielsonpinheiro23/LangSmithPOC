/**
 * Test case from the shared dataset (datasets/test_cases.json).
 * Used by both Playwright (TS) and LangSmith (Python) evaluations.
 */
export interface TestCase {
  id: string;
  input: string;
  expected_keywords: string[];
  expected_intent: string; // human-readable intent (used by LLM-as-judge)
  category: "factual" | "explanation" | "boundary" | "instructions" | "edge_case" | "adversarial" | "contradiction";
  min_length: number; // minimum acceptable response length in chars
  expected_answer?: string;     // reference answer for semantic comparison
  negative_keywords?: string[]; // if ANY appear → hallucination (hard fail)
  expected_exact?: string;      // exact factual answer (case-insensitive substring match)
  expected_aliases?: string[];  // alternative accepted forms of expected_exact (e.g. "USA" for "United States")
  format?: "numbered_list" | "bullet_list" | "single_sentence" | "json"; // structural format validation
  expected_schema?: string[];   // optional: required top-level JSON keys (used with format: "json")
}

/**
 * Response shape from an OpenAI-compatible chat API.
 */
export interface ChatApiResponse {
  choices: Array<{
    message: {
      role: string;
      content: string;
    };
  }>;
}

/** Classification of why a test case failed. */
export type FailureType =
  | "missing_keyword"
  | "too_short"
  | "unexpected_refusal"
  | "low_score"
  | "low_semantic_score"
  | "low_keyword_coverage"
  | "judge_failed"
  | "incorrect_fact"
  | "format_failure"
  | "contradiction_detected"
  | "nli_contradiction"
  | "contested"
  | "judge_disagreement"
  | "missing_answer"
  | "model_variance";

/**
 * Result of evaluating a single test case.
 * Collected across all tests for the global summary.
 */
export interface EvalResult {
  id: string;
  category: string;
  passed: boolean;
  score: number;            // 0.0–1.0 weighted score
  keywordCoverage: number;
  meetsMinLength: boolean;
  failures: FailureType[];  // empty if passed
  response: string;
  judgeVerdict?: string;    // populated only when LLM judge runs
  latencyMs?: number;       // API round-trip time
}

/**
 * Result of a consistency check for a single prompt.
 */
export interface ConsistencyResult {
  prompt: string;
  avgSimilarity: number;
  minSimilarity: number;
  threshold: number;        // track what threshold was used
  passed: boolean;
}

/**
 * Metadata about the evaluation run.
 * Enables lightweight versioning without external infrastructure.
 */
export interface RunMetadata {
  model: string;
  timestamp: string;
  runId: string;
  llmJudgeEnabled: boolean;
  datasetVersion: string;   // SHA-256 hash of dataset file for reproducibility
}

// ============================================================
// NLI (Natural Language Inference) — model-based grading
//
// Replaces Jaccard/trigram as primary semantic signal when enabled.
// Classifies the relationship between expected answer and response
// as ENTAILMENT, CONTRADICTION, or NEUTRAL.
//
// Enabled via ENABLE_NLI=true environment variable.
// Cost: 1 API call per test case (uses the same chat endpoint).
// ============================================================

/** NLI classification: how the response relates to the expected answer. */
export type NliVerdict = "entailment" | "contradiction" | "neutral";

/**
 * Result of NLI-style evaluation.
 *
 *   entailment   → response conveys the expected answer (possibly rephrased)
 *   contradiction → response asserts something incompatible with expected answer
 *   neutral       → response neither confirms nor denies the expected answer
 *
 * confidence: 0.0–1.0, how certain the classifier is.
 * reasoning:  one-sentence explanation (for logging, not scoring).
 */
export interface NliResult {
  verdict: NliVerdict;
  confidence: number;
  reasoning: string;
}
