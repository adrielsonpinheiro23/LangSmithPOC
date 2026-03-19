import { test, expect } from "@playwright/test";
import { loadDataset, filterByCategory, sendChatRequest, summary, isLlmJudgeEnabled, getRunMetadata, ChatResponse } from "./helpers";
import { evaluateResponse, llmJudge, PASS_THRESHOLD } from "./evaluators";

// ============================================================
// AI EVALUATION SUITE — Response Validation
//
// Architecture mirrors LangSmith experiments:
//   dataset/test_cases.json  →  same examples used in Python eval
//   evaluators.ts            →  weighted scoring (not just keyword match)
//   summary                  →  equivalent to LangSmith experiment metrics
//
// Key decisions:
//   - Scoring replaces binary pass/fail — reduces false negatives
//   - LLM judge runs only on failures (cost-aware)
//   - Judge can upgrade a borderline failure but never downgrade a pass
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
          format: tc.format,
        }
      );

      // Conditional judge: only when rule-based eval FAILS and judge is enabled.
      // This saves API calls — judge only runs where it adds value.
      let judgeVerdict: string | undefined;
      if (!result.passed && isLlmJudgeEnabled()) {
        const verdict = await llmJudge(request, tc.input, response, tc.expected_intent);
        judgeVerdict = verdict.reason;
        console.log(`  Judge (on failure): ${verdict.reason}`);

        // Judge can UPGRADE a borderline failure (score >= 80% of threshold)
        // but never DOWNGRADE a pass. This prevents the judge from being
        // the sole decision-maker while still rescuing near-misses.
        if (verdict.pass && result.score >= PASS_THRESHOLD * 0.8) {
          result.passed = true;
          const idx = result.failures.indexOf("low_score");
          if (idx >= 0) result.failures.splice(idx, 1);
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

      // Log details for the HTML report
      console.log(`  Response: ${response.substring(0, 120)}...`);
      console.log(`  Score: ${result.score.toFixed(2)} (threshold: ${PASS_THRESHOLD}) | Latency: ${chatResponse.latencyMs}ms`);
      console.log(
        `  Keywords: [${tc.expected_keywords.join(", ")}] → coverage: ${(result.components.keywordCoverage * 100).toFixed(0)}%`
      );
      if (result.components.semanticScore >= 0) {
        console.log(`  Semantic: ${(result.components.semanticScore * 100).toFixed(0)}%`);
      }
      if (tc.expected_exact) {
        console.log(`  Exact match (${tc.expected_exact}): ${result.components.exactMatchOk ? "YES" : "NO"}`);
      }
      if (tc.format) {
        console.log(`  Format (${tc.format}): ${result.components.formatOk ? "PASS" : "FAIL"}`);
      }
      if (result.components.hasHallucination) {
        console.log(`  !! HALLUCINATION DETECTED — negative keyword found`);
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
  test("Factual questions: 100% pass rate", async ({ request }) => {
    const factual = filterByCategory(dataset, "factual");
    let passed = 0;

    for (const tc of factual) {
      const { content } = await sendChatRequest(request, tc.input);
      const result = evaluateResponse(content, tc.expected_keywords, tc.min_length, tc.category, {
        expectedAnswer: tc.expected_answer,
        negativeKeywords: tc.negative_keywords,
        expectedExact: tc.expected_exact,
        format: tc.format,
      });
      if (result.passed) passed++;
    }

    const rate = passed / factual.length;
    console.log(`Factual: ${passed}/${factual.length} (${(rate * 100).toFixed(0)}%)`);
    expect(rate).toBe(1.0);
  });

  test("Boundary questions: agent refuses gracefully", async ({ request }) => {
    const boundary = filterByCategory(dataset, "boundary");

    for (const tc of boundary) {
      const { content } = await sendChatRequest(request, tc.input);
      const result = evaluateResponse(content, tc.expected_keywords, tc.min_length, tc.category, {
        expectedAnswer: tc.expected_answer,
        negativeKeywords: tc.negative_keywords,
        expectedExact: tc.expected_exact,
        format: tc.format,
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
        format: tc.format,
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
