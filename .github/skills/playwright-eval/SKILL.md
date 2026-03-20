# Playwright AI Evaluation Skill

---
name: playwright-eval
description: Execute and interpret Playwright API evaluation tests for AI chat agents. Use when running test suites, reading test results, understanding evaluation architecture, debugging test failures, or configuring Playwright for AI endpoint testing.
---

## Overview

This skill covers the Playwright TypeScript evaluation pipeline:

- **Test Execution**: Running suites, interpreting output, env flags
- **Test Architecture**: 5 suites, 30 tests, category-based validation
- **Result Interpretation**: Scores, failures, latency, quality gates
- **Configuration**: playwright.config.ts, env vars, workers, timeouts

## Test Suite Architecture

### File Map

| File | Purpose | Key Exports |
|------|---------|-------------|
| `types.ts` | Interfaces | TestCase, EvalResult, FailureType (16 types), NliResult, RunMetadata |
| `evaluators.ts` | Scoring engine | evaluateResponse, nliEvaluate, llmJudge, extractFinalAnswer, hasHedging, isStrongContradiction, containsDirectAnswer, PASS_THRESHOLD |
| `helpers.ts` | Infrastructure | sendChatRequest, loadDataset, TestSummary (with NLI audit + judge impact tracking) |
| `chat-api.spec.ts` | Main tests | 4 suites + Risk-Gated Dual Signal (weighted risk scoring, conditional judge) |
| `consistency.spec.ts` | Stability | Repeated prompt comparison |

### Evaluation Pipeline (when NLI enabled)

```
Input → Chat API → Response
  → evaluateResponse() [rule-based + NLI scoring]
    → extractFinalAnswer() strips contrast markers for NLI
    → hasHedging() reduces entailment confidence if hedged
    → isStrongContradiction() soft margin (hard fail at threshold+0.10, buffer zone below)
    → containsDirectAnswer() catches semantic illusions
  → Risk-Gated Dual Signal [in chat-api.spec.ts]
    → Weighted risk score (borderline=+2, midContradiction=+2, lowEntailment=+1, signalConflict=+3, lacksAnswer=+2)
    → Judge called when riskScore >= 3 OR high-confidence contradiction
    → Deterministic downgrade (cap at PASS_THRESHOLD - 0.05, never score * 0.5)
  → TestSummary records NLI audit + judge impact
```

### Execution Commands

```bash
# Full suite
GITHUB_TOKEN=$TOKEN npx playwright test

# API evaluation only
npm run test:api

# Consistency only
npm run test:consistency

# List tests without running
npx playwright test --list

# Specific test case
npx playwright test --grep "TC-001"

# Specific category
npx playwright test --grep "factual"

# With LLM judge
ENABLE_LLM_JUDGE=true npx playwright test

# With retry on transient errors
ENABLE_RETRY=true npx playwright test

# HTML report
npm run report
```

### Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `GITHUB_TOKEN` | — | Bearer token for LLM API |
| `CHAT_API_BASE_URL` | `https://models.inference.ai.azure.com` | API endpoint |
| `ENABLE_LLM_JUDGE` | `false` | Opt-in LLM-as-judge (risk-gated when NLI active) |
| `ENABLE_RETRY` | `false` | Retry on 429/5xx |
| `ENABLE_EMBEDDINGS` | `false` | Opt-in embedding similarity boost |
| `ENABLE_NLI` | `false` | Opt-in NLI evaluation (primary semantic signal) |
| `NLI_CONTRADICTION_THRESHOLD` | `0.70` | NLI contradiction confidence threshold |

### TypeScript Compilation

```bash
# Verify all files compile cleanly after edits
cd playwright
npx tsc --noEmit --target es2020 --moduleResolution node --esModuleInterop \
  playwright.config.ts tests/chat-api.spec.ts tests/consistency.spec.ts \
  tests/evaluators.ts tests/helpers.ts tests/types.ts
```

```
======================================================================
  AI EVALUATION SUITE — TEST SUMMARY
======================================================================
  Model:     gpt-4o-mini
  Timestamp: 2026-03-19T10:00:00.000Z
  Run ID:    run-1710835200000
  LLM Judge: DISABLED
  Dataset:   a1b2c3d4e5f6

  Overall: 18/19 passed (95%)  [OK]
  Avg score: 0.87 / 1.00
  Quality threshold: 85%

  [PASS] factual: 7/7 (avg score: 0.95)
  [PASS] explanation: 4/4 (avg score: 0.82)
  [FAIL] edge_case: 1/2 (avg score: 0.60)
  ...

  Failure breakdown:
    missing_keyword: 1
    low_score: 1

  Failed tests:
    TC-015 [edge_case] score: 0.45 — missing_keyword, low_score

  Latency (19 calls):
    avg: 1200ms  min: 800ms  max: 2100ms  p95: 1900ms
  Tokens: 4,250 (~$0.0013 est.)
======================================================================
```

### Quality Gate

- **PASS**: Pass rate ≥ 85% (QUALITY_THRESHOLD)
- **WARNING**: Pass rate < 85% — action required
- Configured in `helpers.ts` as `QUALITY_THRESHOLD = 0.85`
- PASS_THRESHOLD = 0.70 (per-test score threshold)

### NLI Audit Output (when ENABLE_NLI=true)

```
  NLI calibration (19 evaluations):
    Verdicts: entailment=14 contradiction=3 neutral=2
    Avg confidence: entail=87% contra=78% neutral=45%

  NLI risk-gated audit (19 tests):
    Judge triggered: 4/19 (21% — target ~20%)
    Judge disagreements: 1 (25% of judge calls)
    >>> WARNING: disagreement rate exceeds 15% — review calibration <<<
    Judge changed outcome: 1 (25% of judge calls)
```

### Failure Types (16 total)

| Failure Type | Severity | Trigger |
|-------------|----------|--------|
| `incorrect_fact` | Critical | Hallucination or exact match miss |
| `nli_contradiction` | Critical | NLI contradiction above threshold |
| `contested` | High | Hard-fail degraded by judge arbitration |
| `judge_disagreement` | Medium | Judge disagrees on borderline pass |
| `missing_answer` | Medium | Expected answer text absent from response (semantic illusion) |
| `judge_failed` | Medium | Judge veto on borderline pass (heuristic mode) |
| `unexpected_refusal` | High | Model refused a valid question |
| `format_failure` | High | Response doesn't match expected format |
| `contradiction_detected` | Medium | Response contains both correct/incorrect |
| `low_semantic_score` | Medium | Semantic similarity too low |
| `missing_keyword` | Medium | No expected keywords found |
| `low_keyword_coverage` | Low | Partial keyword coverage |
| `too_short` | Low | Below min_length |
| `low_score` | Low | General score miss |
| `model_variance` | Info | Retry would have passed |
| `hallucination` | Critical | Negative keyword detected |

### Snapshot Files

Each run saves to `eval-results/run-{timestamp}.json`:
```json
{
  "metadata": { "model": "gpt-4o-mini", "runId": "...", "datasetVersion": "..." },
  "total": 19, "passed": 18, "passRate": 0.947,
  "failureCounts": { "missing_keyword": 1 },
  "latencyStats": { "avgMs": 1200, "p95Ms": 1900 },
  "results": [{ "id": "TC-001", "score": 0.95, "passed": true, ... }]
}
```

## Common Patterns

### Adding a New Test Suite

```typescript
test.describe("New Suite Name", () => {
  for (const tc of dataset.filter(tc => tc.category === "target")) {
    test(`[${tc.id}] description`, async ({ request }) => {
      const { content, latencyMs } = await sendChatRequest(request, tc.input);
      const result = evaluateResponse(content, tc.expected_keywords, tc.min_length, tc.category, {
        expectedAnswer: tc.expected_answer,
        negativeKeywords: tc.negative_keywords,
        expectedExact: tc.expected_exact,
        format: tc.format,
      });
      summary.record({ id: tc.id, category: tc.category, ...result, response: content, latencyMs });
      expect(result.passed).toBe(true);
    });
  }
});
```

### Debugging a Specific Failure

```bash
# Run with verbose output
npx playwright test --grep "TC-015" --reporter=list

# Check the HTML report for full logs
npx playwright show-report
```

## Anti-Patterns

- **Don't** increase `workers` above 1 — free-tier APIs rate-limit aggressively
- **Don't** set `retries > 0` in config — use `ENABLE_RETRY` env flag instead (retry at API level, not test level)
- **Don't** add `test.setTimeout()` per test — use global `timeout` in config
- **Don't** hardcode tokens in test files — always use env vars
- **Don't** use `score * 0.5` for arbitration — use deterministic downgrade (`Math.min(score, PASS_THRESHOLD - 0.05)`)
- **Don't** use boolean OR for risk flags — use weighted risk scoring (`riskScore += weight`)
- **Don't** pass full response to NLI — use `extractFinalAnswer()` to focus on the conclusion
- **Don't** trust NLI entailment blindly — check `containsDirectAnswer()` for semantic illusions
- **Don't** treat all contradictions equally — use `isStrongContradiction()` soft margin (buffer zone at threshold to threshold+0.10)
