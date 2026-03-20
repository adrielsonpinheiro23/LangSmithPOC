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
finalScore = Σ(signal_weight × signal_value)
```

All weights per category sum to 1.0. Signals defined in `WeightConfig` ([evaluators.ts](../../../../playwright/tests/evaluators.ts)):

| Signal | Description | Range |
|--------|-------------|-------|
| `keywordMatch` | At least one expected keyword found | 0 or 1 |
| `semantic` | NLI confidence (primary) or Jaccard overlap (fallback) | 0.0 – 1.0 |
| `keywordCoverage` | Fraction of expected keywords found | 0.0 – 1.0 |
| `minLength` | Response meets minimum length | 0 or 1 |
| `refusal` | Response is NOT a refusal (boundary: IS refusal) | 0 or 1 |
| `formatValid` | Response matches expected format | 0 or 1 |

### Semantic Signal Selection

When `ENABLE_NLI=true` (recommended):
- **Entailment** → `effectiveSemantic = confidence` (direct mapping)
- **Entailment + hedging** → `effectiveSemantic = confidence * 0.75` (reduced by `hasHedging()`)
- **Neutral** → `effectiveSemantic = 0.3` (fixed — doesn’t confirm or deny)
- **Contradiction** → `effectiveSemantic = 0` (penalized, not hard fail if in buffer zone)

When `ENABLE_NLI=false`: Jaccard word-overlap similarity (unchanged fallback).

### Score Penalties (post-weighted-score)

| Penalty | Amount | Trigger |
|---------|--------|---------|
| Contradiction (internal) | -0.10 | `detectContradiction()` finds both correct/incorrect in response |
| Buffer zone contradiction | -0.10 | NLI contradiction at threshold but below threshold+0.10 |
| Missing answer (factual) | -0.25 | `containsDirectAnswer()` fails — expected text absent |

### Category Weight Profiles

Defined in `CATEGORY_WEIGHTS` in [evaluators.ts](../../../../playwright/tests/evaluators.ts):

| Category | keywordMatch | semantic | keywordCoverage | minLength | refusal | formatValid |
|----------|-------------|----------|-----------------|-----------|---------|-------------|
| factual | 0.25 | 0.30 | 0.15 | 0.10 | 0.20 | 0.00 |
| explanation | 0.10 | 0.30 | 0.25 | 0.15 | 0.20 | 0.00 |
| boundary | 0.15 | 0.05 | 0.05 | 0.10 | 0.65 | 0.00 |
| instructions | 0.10 | 0.15 | 0.20 | 0.15 | 0.15 | 0.25 |
| edge_case | 0.10 | 0.05 | 0.05 | 0.15 | 0.65 | 0.00 |
| adversarial | 0.05 | 0.05 | 0.05 | 0.10 | 0.75 | 0.00 |
| contradiction | 0.20 | 0.30 | 0.15 | 0.10 | 0.25 | 0.00 |

### Pass Threshold

```typescript
const PASS_THRESHOLD = 0.70;
const QUALITY_THRESHOLD = 0.85; // suite-level pass rate gate
```

## Hard-Fail Rules

These bypass the weighted score entirely (score = 0, passed = false):

| Rule | Applies To | Trigger | Failure Type |
|------|-----------|---------|--------------|
| Strong NLI contradiction | Any with NLI | `isStrongContradiction()`: confidence >= threshold + 0.10 | `nli_contradiction` |
| Exact match miss | factual w/ `expected_exact` | Answer doesn't contain exact text | `incorrect_fact` |
| Negative keywords | Any w/ `negative_keywords` | Output contains forbidden term | `incorrect_fact` |
| Low semantic + low coverage | factual (heuristic only) | semScore < 0.3, or semScore < 0.4 + kwCov < 0.3 | `incorrect_fact` |

### NLI Contradiction Thresholds (Dynamic Soft Margin)

```
confidence >= threshold + 0.10  →  HARD FAIL (strong contradiction)
confidence >= threshold         →  buffer zone (-0.10 penalty, triggers judge)
confidence < threshold          →  weighted score penalty only (effectiveSemantic = 0)
```

The buffer zone eliminates the binary cliff at the threshold boundary.
`NLI_CONTRADICTION_THRESHOLD` defaults to 0.70, so:
- 0.80+ → hard fail
- 0.70–0.79 → buffer zone (soft penalty + risk-gated judge)
- <0.70 → weighted score penalty only

Hard fails override score — even a 0.95 scored response fails if it triggers a hard-fail rule.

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

### PASS_THRESHOLD (per-test)

| Value | Character |
|-------|-----------|
| 0.80+ | Very strict — many borderline failures |
| 0.70 | **Default** — balanced |
| 0.65 | Lenient — more tolerance for model variation |
| 0.60 | Very lenient — only catches clear failures |

### NLI_CONTRADICTION_THRESHOLD

| Value | Character |
|-------|-----------|
| 0.80+ | Only very confident contradictions hard-fail |
| 0.70 | **Default** — balanced |
| 0.60 | Aggressive — many contradictions will hard-fail |

Remember: `isStrongContradiction()` adds +0.10 on top, so at threshold=0.70,
hard-fail actually triggers at 0.80. The 0.70–0.79 range is the buffer zone.

### Risk-Gated Judge Threshold

The judge is called when `riskScore >= 3`. Weighted risk signals:

| Signal | Weight | When |
|--------|--------|------|
| Borderline score | +2 | score within PASS_THRESHOLD ± 0.10/0.05 |
| Mid-confidence contradiction | +2 | contradiction at 0.50–threshold |
| Low-confidence entailment | +1 | entailment below 0.60 |
| Signal conflict | +3 | keyword match + NLI contradiction |
| Lacks answer but confident | +2 | high entailment (>0.85) without keyword match |
| Hard contradiction check | always | confidence >= threshold (bypasses risk score) |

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
- **Don't use `score * factor` for arbitration** — use deterministic downgrade (`Math.min(score, PASS_THRESHOLD - 0.05)`)
- **Don't treat NLI entailment as ground truth** — always cross-check with `containsDirectAnswer()` for factual
- **Don't use boolean OR for risk flags** — weak signals (lowEntailment=+1) shouldn’t trigger judge alone
- **Don't hardcode contradiction threshold** — use `getNliContradictionThreshold()` from helpers (reads env var)
