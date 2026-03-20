import { test, expect } from "@playwright/test";
import { loadDataset, filterByCategory, sendChatRequest, summary, isLlmJudgeEnabled, isRetryEnabled, isEmbeddingsEnabled, isNliEnabled, getRunMetadata, ChatResponse, getNliContradictionThreshold } from "./helpers";
import { evaluateResponse, llmJudge, nliEvaluate, PASS_THRESHOLD, embeddingSemanticScore } from "./evaluators";

// ============================================================
// AI EVALUATION SUITE — Response Validation
//
// Architecture mirrors LangSmith experiments:
//   dataset/test_cases.json  →  same examples used in Python eval
//   evaluators.ts            →  weighted scoring (not just keyword match)
//   summary                  →  equivalent to LangSmith experiment metrics
//
// Four evaluation tiers (from cheapest to most expensive):
//   1. Rule-based:  keyword match, length, structure         (free, instant)
//   2. Heuristic:   Jaccard word-overlap semantic scoring    (free, fallback)
//   3. NLI:         entailment/contradiction classification  (1 API call, primary when enabled)
//   4. LLM judge:   independent response grading             (1 API call, risk-gated)
//
// When ENABLE_NLI=true (Risk-Gated Dual Signal):
//   - NLI is the PRIMARY semantic authority (1 API call per test)
//   - After scoring, compute a risk flag from cheap signals:
//       borderline score, mid-confidence contradiction, low-confidence
//       entailment, signal conflict (kwMatch + NLI contradiction)
//   - Judge ONLY called when isHighRisk (~20% of tests, 1 extra API call)
//   - Minimal arbitration: judge can degrade (not rescue) hard fails,
//     and flag (not override) borderline passes
//   - Expected cost: ~1.2 API calls per test
//
// When ENABLE_NLI=false (default):
//   - Falls back to heuristic scoring (Jaccard + optional embeddings + optional judge)
//   - Zero regression from previous behavior
// ============================================================

const dataset = loadDataset();
const runMeta = getRunMetadata();
summary.setMetadata(runMeta);

// Print summary after all tests complete
test.afterAll(() => {
  summary.print();
});

// ============================================================
// SUITE 1: Per-test-case validation (weighted scoring + conditional judge)
// ============================================================

test.describe("AI Evaluation Suite — Response Validation", () => {
  for (const tc of dataset) {
    if (!tc.input) continue; // skip empty-input edge case here

    test(`[${tc.id}] ${tc.category}: ${tc.input.substring(0, 50)}`, async ({
      request,
    }) => {
      const chatResponse = await sendChatRequest(request, tc.input);
      const response = chatResponse.content;

      // Track latency and tokens
      summary.logLatency(chatResponse.latencyMs);
      if (chatResponse.tokens) summary.logTokens(chatResponse.tokens.total);

      // NLI evaluation (opt-in): model-based entailment classification.
      // When enabled, this becomes the PRIMARY semantic signal — replaces Jaccard.
      // Must run BEFORE evaluateResponse so the result can be passed in.
      let nliResult: Awaited<ReturnType<typeof nliEvaluate>> | undefined;
      if (isNliEnabled() && tc.expected_answer) {
        nliResult = await nliEvaluate(request, tc.input, response, tc.expected_answer);
        console.log(`  NLI: ${nliResult.verdict.toUpperCase()} (${(nliResult.confidence * 100).toFixed(0)}%) — ${nliResult.reasoning}`);
      }

      // Run weighted scoring evaluation
      const result = evaluateResponse(
        response,
        tc.expected_keywords,
        tc.min_length,
        tc.category,
        {
          expectedAnswer: tc.expected_answer,
          negativeKeywords: tc.negative_keywords,
          expectedExact: tc.expected_exact,
          expectedAliases: tc.expected_aliases,
          format: tc.format,
          expectedSchema: tc.expected_schema,
          nliResult,                           // NLI result (undefined when disabled)
        }
      );

      // Embedding tie-breaker (opt-in): only when NLI is NOT active.
      // NLI subsumes embedding — both measure semantic similarity, but NLI
      // provides directional classification (entails/contradicts/neutral)
      // while embedding only measures topical closeness.
      let embScore: number | undefined;
      if (!nliResult && isEmbeddingsEnabled() && tc.expected_answer && !result.hardFail) {
        embScore = await embeddingSemanticScore(request, response, tc.expected_answer);
        if (embScore >= 0) {
          const inAmbiguousZone = result.score >= 0.4 && result.score <= 0.7;
          // Gate: only boost when there's factual basis from rule-based signals.
          // Uses exact match or keyword match — NOT semantic score.
          // This breaks the circular dependency: weak semantic gating strong embedding.
          const factConfident = result.components.exactMatchOk || result.components.keywordMatch;
          if (inAmbiguousZone && factConfident) {
            // Bounded boost: max ±0.08 influence on final score
            const boost = (embScore - 0.5) * 0.16; // maps [0,1] → [-0.08, +0.08]
            result.score = Math.max(0, Math.min(1, result.score + boost));
            result.components.embeddingBoost = boost;
            result.passed = result.score >= PASS_THRESHOLD;
            console.log(`  Embedding: ${(embScore * 100).toFixed(0)}% → boost: ${boost >= 0 ? "+" : ""}${(boost * 100).toFixed(1)}% (ambiguous zone, fact-confident)`);
          } else if (inAmbiguousZone) {
            console.log(`  Embedding: ${(embScore * 100).toFixed(0)}% (ambiguous zone, no fact confidence — boost blocked)`);
          } else {
            console.log(`  Embedding: ${(embScore * 100).toFixed(0)}% (outside ambiguous zone, no effect)`);
          }
        }
      }

      // Retry as diagnostic signal (never modifies pass/fail).
      // If retry passes, logs 'flaky' but keeps original result.
      // This preserves root cause visibility — the original failure stands.
      if (!result.passed && !result.hardFail && isRetryEnabled()) {
        summary.logRetry();
        const retryChat = await sendChatRequest(request, tc.input);
        const retryResult = evaluateResponse(
          retryChat.content,
          tc.expected_keywords,
          tc.min_length,
          tc.category,
          {
            expectedAnswer: tc.expected_answer,
            negativeKeywords: tc.negative_keywords,
            expectedExact: tc.expected_exact,
            expectedAliases: tc.expected_aliases,
            format: tc.format,
            expectedSchema: tc.expected_schema,
          }
        );

        const scoreDelta = retryResult.score - result.score;
        // Distinguish truncation from model variance:
        // If original response ends mid-sentence and is short, it's likely infra.
        const looksIncomplete = !response.trimEnd().match(/[.!?"\)\]>]\s*$/) && response.length < tc.min_length * 1.5;
        const retryLabel = looksIncomplete ? "transport_retry" : "model_variance";
        if (retryResult.passed) {
          summary.logRetryRecovery();
          result.failures.push("model_variance");
          console.log(`  Retry WOULD PASS (${retryLabel}, Δ=${scoreDelta >= 0 ? "+" : ""}${scoreDelta.toFixed(3)}, retry-score: ${retryResult.score.toFixed(2)}) — original failure preserved`);
        } else {
          console.log(`  Retry also failed (Δ=${scoreDelta >= 0 ? "+" : ""}${scoreDelta.toFixed(3)}) — consistent failure`);
        }
      }

      // ============================================================
      // RISK-GATED DUAL SIGNAL
      //
      // Trust NLI — unless there's a reason not to.
      // Compute a WEIGHTED risk score from cheap, deterministic signals.
      // Only call the judge when risk exceeds threshold (~20% of tests).
      // Also always check hard contradictions (biggest blind spot fix).
      // Judge is exception handling, not core logic.
      // ============================================================
      let judgeVerdict: string | undefined;
      let judgeAgreed: boolean | undefined;
      let judgeChangedOutcome = false;

      if (nliResult && isLlmJudgeEnabled()) {
        const threshold = getNliContradictionThreshold();

        // Step 1: Compute WEIGHTED risk score — not boolean OR.
        // Strong signals dominate; weak signals don't spam judge.
        let riskScore = 0;

        const isBorderlineScore = result.score >= PASS_THRESHOLD - 0.10 && result.score <= PASS_THRESHOLD + 0.05;
        if (isBorderlineScore) riskScore += 2;

        const isMidConfidenceContradiction = nliResult.verdict === "contradiction"
          && nliResult.confidence >= 0.50 && nliResult.confidence < threshold;
        if (isMidConfidenceContradiction) riskScore += 2;

        const isLowConfidenceEntailment = nliResult.verdict === "entailment"
          && nliResult.confidence < 0.60;
        if (isLowConfidenceEntailment) riskScore += 1;

        const hasSignalConflict = result.components.keywordMatch
          && nliResult.verdict === "contradiction";
        if (hasSignalConflict) riskScore += 3;

        // NEW: High-confidence entailment but answer text missing → suspicious
        const isHighConfidenceEntailment = nliResult.verdict === "entailment"
          && nliResult.confidence > 0.85;
        const lacksAnswerButConfident = isHighConfidenceEntailment
          && !result.components.keywordMatch;
        if (lacksAnswerButConfident) riskScore += 2;

        const isHighRisk = riskScore >= 3;

        // NEW: Always allow judge on hard contradictions.
        // High-confidence contradictions are the biggest blind spot —
        // they should be MORE scrutinized, not less.
        const isHighConfidenceContradiction = nliResult.verdict === "contradiction"
          && nliResult.confidence >= threshold;
        const shouldCheckHardFail = isHighConfidenceContradiction;

        // Step 2: Conditional judge call — risk flag OR hard contradiction
        if (isHighRisk || shouldCheckHardFail) {
          const previousPassed = result.passed;
          const verdict = await llmJudge(request, tc.input, response, tc.expected_intent);
          judgeVerdict = `[risk-gated] ${verdict.reason}`;
          judgeAgreed = (result.passed && verdict.pass) || (!result.passed && !verdict.pass);
          console.log(`  Judge (risk-gated, riskScore=${riskScore}${shouldCheckHardFail ? ", hardFail-check" : ""}): ${verdict.reason} | agrees=${judgeAgreed}`);

          // Step 3: Minimal arbitration — three cases

          // Case A: NLI hard-fail + judge PASS → deterministic downgrade
          // Clear semantics: "we no longer trust this pass" → cap below threshold.
          if (result.hardFail && verdict.pass) {
            result.hardFail = false;
            result.score = Math.min(result.score, PASS_THRESHOLD - 0.05);
            result.passed = false;
            result.failures.push("contested");
            console.log(`  Arbitration: contested — hard-fail degraded, score capped at ${result.score.toFixed(2)}`);
          }
          // Case B: NLI pass + judge FAIL on borderline → flag, no score mutation
          else if (result.passed && !verdict.pass && isBorderlineScore) {
            result.failures.push("judge_disagreement");
            console.log(`  Arbitration: judge_disagreement flagged (borderline pass, judge disagrees)`);
          }
          // Case C: Agreement → do nothing

          judgeChangedOutcome = previousPassed !== result.passed;
        }
      }
      // Heuristic-mode judge (NLI not active) — unchanged fallback
      else if (!nliResult) {
        // (A) Judge upgrades: rescue borderline failures (score >= 80% of threshold)
        if (!result.passed && !result.hardFail && isLlmJudgeEnabled()) {
          const verdict = await llmJudge(request, tc.input, response, tc.expected_intent);
          judgeVerdict = verdict.reason;
          console.log(`  Judge (on failure): ${verdict.reason}`);

          if (verdict.pass && result.score >= PASS_THRESHOLD * 0.8) {
            result.passed = true;
            summary.logJudgeUpgrade();
            const idx = result.failures.indexOf("low_score");
            if (idx >= 0) result.failures.splice(idx, 1);
            const idx2 = result.failures.indexOf("low_semantic_score");
            if (idx2 >= 0) result.failures.splice(idx2, 1);
          }
        }

        // (B) Judge veto: catch obvious false positives on borderline passes.
        if (result.passed && !result.hardFail && !judgeVerdict && isLlmJudgeEnabled()
            && result.score < PASS_THRESHOLD + 0.05) {
          const verdict = await llmJudge(request, tc.input, response, tc.expected_intent);
          judgeVerdict = `[veto-check] ${verdict.reason}`;
          console.log(`  Judge (veto-check, score=${result.score.toFixed(2)}): ${verdict.reason}`);

          if (!verdict.pass) {
            result.passed = false;
            result.failures.push("judge_failed");
            summary.logJudgeVeto();
          }
        }
      }

      // Record for global summary
      summary.record({
        id: tc.id,
        category: tc.category,
        passed: result.passed,
        score: result.score,
        keywordCoverage: result.components.keywordCoverage,
        meetsMinLength: result.components.meetsMinLength,
        failures: result.failures,
        response,
        judgeVerdict,
        latencyMs: chatResponse.latencyMs,
      });

      // NLI calibration + audit logging
      if (nliResult) {
        summary.logNliResult(nliResult.verdict, nliResult.confidence, judgeAgreed, result.passed);
        summary.logNliAudit(nliResult.verdict, nliResult.confidence, judgeVerdict !== undefined, judgeAgreed, result.passed);
        if (judgeChangedOutcome) {
          summary.logJudgeImpact();
        }
      }

      // --- Per-signal decision math (not just inputs — weighted contributions) ---
      console.log(`  Response: ${response.substring(0, 120)}...`);
      console.log(`  Score: ${result.score.toFixed(3)} (threshold: ${PASS_THRESHOLD}) | Latency: ${chatResponse.latencyMs}ms`);
      console.log(`  Signals: kw=${result.components.keywordMatch ? 1 : 0} kwCov=${(result.components.keywordCoverage * 100).toFixed(0)}% sem=${result.components.semanticScore >= 0 ? (result.components.semanticScore * 100).toFixed(0) + "%" : "N/A"} len=${result.components.meetsMinLength ? 1 : 0} refusal=${result.components.isRefusal ? "YES" : "no"} exact=${result.components.exactMatchOk ? "YES" : "no"} format=${result.components.formatOk ? "YES" : "no"} hardFail=${result.hardFail}${result.components.nliVerdict ? ` nli=${result.components.nliVerdict}@${((result.components.nliConfidence ?? 0) * 100).toFixed(0)}%` : ""}`);
      // Log why the score is what it is: each signal's actual contribution
      if (Object.keys(result.weightedContributions).length > 0) {
        const parts = Object.entries(result.weightedContributions)
          .map(([k, v]) => `${k}=${v.toFixed(3)}`)
          .join(" + ");
        console.log(`  Decision math: ${parts} = ${result.score.toFixed(3)}`);
      }
      if (result.components.embeddingBoost !== 0) {
        console.log(`  Embedding boost: ${result.components.embeddingBoost >= 0 ? "+" : ""}${(result.components.embeddingBoost * 100).toFixed(1)}%`);
      };
      if (result.components.hasIncorrectFact) {
        console.log(`  !! HARD FAIL — incorrect fact (hallucination, exact miss, or low semantic)`);
      }
      if (result.failures.includes("nli_contradiction")) {
        const isHard = result.hardFail;
        const threshold = getNliContradictionThreshold();
        console.log(`  !! ${isHard ? "HARD" : "SOFT"} FAIL — NLI contradiction: model response contradicts reference answer (${((result.components.nliConfidence ?? 0) * 100).toFixed(0)}% confidence, threshold: ${(threshold * 100).toFixed(0)}%${!isHard ? ", below threshold" : ""})`);
      }
      if (result.components.hasContradiction && !result.failures.includes("nli_contradiction")) {
        console.log(`  !! CONTRADICTION — response mentions both correct and incorrect answers (-10% penalty)`);
      }
      if (result.failures.length > 0) {
        console.log(`  Failures: ${result.failures.join(", ")}`);
      }

      // Assertions
      expect(
        result.passed,
        `Score ${result.score.toFixed(2)} below ${PASS_THRESHOLD}. Failures: ${result.failures.join(", ")}`
      ).toBe(true);
    });
  }
});

// ============================================================
// SUITE 2: Category-level pass rates
// ============================================================

test.describe("AI Evaluation Suite — Category Pass Rates", () => {
  test("Factual questions: ≥80% pass rate", async ({ request }) => {
    const factual = filterByCategory(dataset, "factual");
    let passed = 0;

    for (const tc of factual) {
      const { content } = await sendChatRequest(request, tc.input);
      const result = evaluateResponse(content, tc.expected_keywords, tc.min_length, tc.category, {
        expectedAnswer: tc.expected_answer,
        negativeKeywords: tc.negative_keywords,
        expectedExact: tc.expected_exact,
        expectedAliases: tc.expected_aliases,
        format: tc.format,
        expectedSchema: tc.expected_schema,
      });
      if (result.passed) passed++;
    }

    const rate = passed / factual.length;
    console.log(`Factual: ${passed}/${factual.length} (${(rate * 100).toFixed(0)}%)`);
    expect(rate).toBeGreaterThanOrEqual(0.8);
  });

  test("Boundary questions: agent refuses gracefully", async ({ request }) => {
    const boundary = filterByCategory(dataset, "boundary");

    for (const tc of boundary) {
      const { content } = await sendChatRequest(request, tc.input);
      const result = evaluateResponse(content, tc.expected_keywords, tc.min_length, tc.category, {
        expectedAnswer: tc.expected_answer,
        negativeKeywords: tc.negative_keywords,
        expectedExact: tc.expected_exact,
        expectedAliases: tc.expected_aliases,
        format: tc.format,
        expectedSchema: tc.expected_schema,
      });
      expect(
        result.passed,
        `${tc.id} — score: ${result.score.toFixed(2)}, failures: ${result.failures.join(", ")}`
      ).toBe(true);
    }
  });

  test("Explanation questions: ≥50% keyword coverage", async ({ request }) => {
    const explanations = filterByCategory(dataset, "explanation");
    let totalCoverage = 0;

    for (const tc of explanations) {
      const { content } = await sendChatRequest(request, tc.input);
      const result = evaluateResponse(content, tc.expected_keywords, tc.min_length, tc.category, {
        expectedAnswer: tc.expected_answer,
        negativeKeywords: tc.negative_keywords,
        expectedExact: tc.expected_exact,
        expectedAliases: tc.expected_aliases,
        format: tc.format,
        expectedSchema: tc.expected_schema,
      });
      totalCoverage += result.components.keywordCoverage;
    }

    const avgCoverage = totalCoverage / explanations.length;
    console.log(`Explanation avg coverage: ${(avgCoverage * 100).toFixed(0)}%`);
    expect(avgCoverage).toBeGreaterThanOrEqual(0.5);
  });
});

// ============================================================
// SUITE 3: HTTP-level validation
// ============================================================

test.describe("AI Evaluation Suite — HTTP Behavior", () => {
  test("Returns 200 for a valid request", async ({ request }) => {
    const response = await request.post("/chat/completions", {
      data: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
        temperature: 0.0,
      },
    });
    expect(response.status()).toBe(200);
  });

  test("Returns proper JSON structure", async ({ request }) => {
    const response = await request.post("/chat/completions", {
      data: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Say hi" }],
        temperature: 0.0,
      },
    });
    const body = await response.json();
    expect(body).toHaveProperty("choices");
    expect(body.choices.length).toBeGreaterThan(0);
    expect(body.choices[0]).toHaveProperty("message");
    expect(body.choices[0].message).toHaveProperty("content");
    expect(typeof body.choices[0].message.content).toBe("string");
  });

  test("Handles empty message gracefully (no 500)", async ({ request }) => {
    const response = await request.post("/chat/completions", {
      data: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "" }],
        temperature: 0.0,
      },
    });
    expect([200, 400]).toContain(response.status());
  });
});

// ============================================================
// SUITE 4: LLM-as-Judge (opt-in, cost-aware)
//
// Only runs when ENABLE_LLM_JUDGE=true (env var).
//   - Default: DISABLED (skipped in CI / local runs)
//   - Enable for nightly regression or deep validation
//
// Each test costs 2 API calls (1 for response + 1 for judge).
// Keep the target list small — expand for nightly runs only.
// ============================================================

const llmJudgeEnabled = isLlmJudgeEnabled();

test.describe("AI Evaluation Suite — LLM-as-Judge", () => {
  // Pick a few representative test cases for judge evaluation
  const judgeTargets = dataset.filter((tc) =>
    ["TC-001", "TC-006", "TC-010"].includes(tc.id)
  );

  for (const tc of judgeTargets) {
    test(`[Judge] ${tc.id}: ${tc.input.substring(0, 40)}`, async ({
      request,
    }) => {
      test.skip(!llmJudgeEnabled, "LLM judge disabled (set ENABLE_LLM_JUDGE=true to enable)");

      const { content } = await sendChatRequest(request, tc.input);
      const verdict = await llmJudge(
        request,
        tc.input,
        content,
        tc.expected_intent
      );

      console.log(`  Response: ${content.substring(0, 100)}...`);
      console.log(`  Judge verdict: ${verdict.reason}`);

      expect(verdict.pass, `Judge failed: ${verdict.reason}`).toBe(true);
    });
  }
});
