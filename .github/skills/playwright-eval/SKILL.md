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
| `types.ts` | Interfaces | TestCase, EvalResult, FailureType, RunMetadata |
| `evaluators.ts` | Scoring engine | evaluateResponse, llmJudge, PASS_THRESHOLD |
| `helpers.ts` | Infrastructure | sendChatRequest, loadDataset, TestSummary |
| `chat-api.spec.ts` | Main tests | 4 suites (validation, category, HTTP, judge) |
| `consistency.spec.ts` | Stability | Repeated prompt comparison |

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
| `ENABLE_LLM_JUDGE` | `false` | Opt-in LLM-as-judge |
| `ENABLE_RETRY` | `false` | Retry on 429/5xx |

## Test Result Interpretation

### Summary Output Structure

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
