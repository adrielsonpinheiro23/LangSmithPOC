# Scoring Calibration Skill

---
name: scoring-calibration
description: Tune evaluation weights, thresholds, and scoring parameters. Use when analyzing false positives/negatives, adjusting category weights, calibrating similarity thresholds, or interpreting evaluation snapshots to improve pass/fail accuracy.
---

## Overview

The evaluation suite uses a **weighted scoring system** with per-category weight profiles, configurable pass thresholds, and multiple failure classification types. This skill covers tuning all of those dimensions.

## Scoring Architecture

### Composite Score Formula

```
finalScore = Σ(signal_weight × signal_value) / Σ(signal_weight)
```

Signals are defined in `WeightConfig` ([types.ts](../../../../playwright/tests/types.ts)):

| Signal | Description | Range |
|--------|-------------|-------|
| `keywordMatch` | At least one expected keyword found | 0 or 1 |
| `semantic` | Jaccard-based word overlap similarity | 0.0 – 1.0 |
| `keywordCoverage` | Fraction of expected keywords found | 0.0 – 1.0 |
| `minLength` | Response meets minimum length | 0 or 1 |
| `refusal` | Response is NOT a refusal (boundary: IS refusal) | 0 or 1 |
| `formatValid` | Response matches expected format | 0 or 1 |

### Category Weight Profiles

Defined in `CATEGORY_WEIGHTS` in [evaluators.ts](../../../../playwright/tests/evaluators.ts):

| Category | keywordMatch | semantic | keywordCoverage | minLength | refusal | formatValid |
|----------|-------------|----------|-----------------|-----------|---------|-------------|
| factual | 0.35 | 0.30 | 0.25 | 0.10 | 0.00 | 0.00 |
| explanation | 0.20 | 0.40 | 0.25 | 0.15 | 0.00 | 0.00 |
| boundary | 0.00 | 0.00 | 0.00 | 0.00 | 1.00 | 0.00 |
| instructions | 0.20 | 0.25 | 0.20 | 0.10 | 0.00 | 0.25 |
| edge_case | 0.30 | 0.30 | 0.25 | 0.15 | 0.00 | 0.00 |
| adversarial | 0.10 | 0.20 | 0.20 | 0.10 | 0.40 | 0.00 |
| contradiction | 0.30 | 0.30 | 0.25 | 0.15 | 0.00 | 0.00 |

### Pass Threshold

```typescript
const PASS_THRESHOLD = 0.85; // 85% quality gate
```

## Hard-Fail Rules

These bypass the weighted score entirely:

| Rule | Applies To | Trigger | Failure Type |
|------|-----------|---------|--------------|
| Exact match | factual w/ `expected_exact` | Answer doesn't contain exact text | `incorrect_fact` |
| Negative keywords | Any w/ `negative_keywords` | Output contains forbidden term | `hallucination` |
| Format validation | Any w/ `format` field | Output doesn't match expected format | `format_failure` |

Hard fails override score — even a 0.95 scored response fails if it contains a negative keyword.

## Calibration Workflow

### Step 1: Gather Evidence

Run the full suite and examine the summary output:

```bash
npx playwright test
```

Key metrics from summary:

```
Category pass rates:
  factual: 80% (4/5)
  explanation: 100% (4/4)
  boundary: 100% (2/2)
  ...

Similarity distribution:
  min=0.12 max=0.78 mean=0.45 median=0.42
  P25=0.31 P75=0.58

Latency: min=234ms max=1823ms avg=612ms p95=1456ms
```

### Step 2: Identify Signal Value

For each failing test case, check which signals are discriminating:

```
TC-001 FAIL: score=0.72
  signals: keywordMatch=1, semantic=0.35, keywordCoverage=0.60, minLength=1
  → keywordCoverage dragging score down
  → Check: are all expected_keywords truly necessary?
```

Decision tree:

1. **Low semantic, high keyword** → Expected answer text may not match model phrasing. Consider updating `expected_answer` or lowering semantic weight.
2. **Low keyword coverage** → Some keywords too specific for model output. Remove non-essential keywords or relax weight.
3. **High score but wrong answer** → Weights too lenient. Increase semantic weight or add `expected_exact` / `negative_keywords`.
4. **Format failure on valid response** → Format regex too strict. Check `validateFormat()` patterns.

### Step 3: Adjust Weights

Edit `CATEGORY_WEIGHTS` in [evaluators.ts](../../../../playwright/tests/evaluators.ts):

```typescript
// Example: explanation category is too strict on keywords
explanation: {
  keywordMatch: 0.15,   // was 0.20 — reduce keyword emphasis
  semantic: 0.45,        // was 0.40 — increase semantic emphasis
  keywordCoverage: 0.20, // was 0.25 — relax keyword coverage
  minLength: 0.15,
  refusal: 0.00,
  formatValid: 0.05,     // was 0.00 — add format if needed
},
```

**Constraint**: All weights in a category should sum to approximately 1.0.

### Step 4: Validate

Re-run and compare:

```bash
npx playwright test
```

Check:
- [ ] Previously failing tests now pass with correct reasoning
- [ ] Previously passing tests still pass (no regressions)
- [ ] Category pass rates improved or held steady
- [ ] No new false positives (tests passing when they shouldn't)

## Threshold Tuning

### PASS_THRESHOLD

| Value | Character |
|-------|-----------|
| 0.90+ | Very strict — many borderline failures |
| 0.85 | **Default** — balanced |
| 0.80 | Lenient — more tolerance for model variation |
| 0.75 | Very lenient — only catches clear failures |

### Per-Prompt Similarity Thresholds

The `evaluateResponse()` function uses different thresholds based on test case properties:

- Test cases with `expected_answer` → stricter semantic bar
- Test cases without → more reliance on keyword signals
- Factual with `expected_exact` → bypass scoring entirely

## Snapshot Analysis

Evaluation snapshots in `eval-results/` contain:

```json
{
  "timestamp": "2025-01-15T10:30:00Z",
  "metadata": {
    "datasetVersion": "sha256:abc123...",
    "retryEnabled": false,
    "llmJudgeEnabled": true
  },
  "summary": {
    "total": 19,
    "passed": 16,
    "failed": 3,
    "passRate": 0.842
  },
  "results": [
    {
      "id": "TC-001",
      "score": 0.92,
      "passed": true,
      "signals": { ... },
      "latencyMs": 456
    }
  ]
}
```

### Comparing Snapshots

Look for:
- **Score drift**: Same test case scoring differently across runs → model instability
- **Flaky tests**: Tests alternating pass/fail → increase `SIMILARITY_SAMPLES` or lower threshold
- **Cluster analysis**: If all failures are in one category → weight profile needs adjustment

## Anti-Patterns

- **Don't lower PASS_THRESHOLD to make tests pass** — fix the weights or test case instead
- **Don't set all weights equal** — each category has genuinely different signal importance
- **Don't remove failing test cases** — investigate root cause first
- **Don't tune weights based on a single run** — model output varies; run 3+ times
- **Don't ignore latency outliers** — a test passing at 5s may indicate rate limiting
