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
  format?: "numbered_list" | "bullet_list" | "single_sentence" | "json"; // structural format validation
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
  | "hallucination"
  | "incorrect_fact"
  | "format_failure"
  | "flaky";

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
