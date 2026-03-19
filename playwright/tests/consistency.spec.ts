import { test, expect } from "@playwright/test";
import { sendChatRequest, summary } from "./helpers";
import { textSimilarity, wordOverlapSimilarity } from "./evaluators";

// ============================================================
// AI EVALUATION SUITE — Consistency Tests
//
// Verifies the AI agent returns stable, consistent answers.
// Catches: hallucination drift, non-determinism, flaky behavior.
//
// Strategy:
//   1. Send the same prompt N times
//   2. Compare all response pairs using combined similarity
//   3. Fail if any pair drops below the threshold
//
// Similarity uses: 60% word-overlap (semantic) + 40% trigram (surface).
//
// Threshold calibration:
//   - Run once and check the similarity distribution in the summary
//   - Set per-prompt thresholds based on the p25 value
//   - Factual prompts should have higher thresholds (stable answers)
//   - Creative prompts naturally vary more (lower thresholds)
// ============================================================

const RUNS_PER_PROMPT = 3;
const DEFAULT_SIMILARITY_THRESHOLD = 0.5;

// Per-prompt threshold overrides — tune after baseline runs.
// Factual questions where we expect near-identical answers get higher thresholds.
const CONSISTENCY_PROMPTS: { prompt: string; threshold?: number }[] = [
  { prompt: "What is the capital of Portugal?", threshold: 0.6 },
  { prompt: "Explain what an API is in one sentence" },
  { prompt: "List 3 benefits of automated testing" },
];

test.describe("AI Evaluation Suite — Consistency Tests", () => {
  for (const { prompt, threshold } of CONSISTENCY_PROMPTS) {
    const minThreshold = threshold ?? DEFAULT_SIMILARITY_THRESHOLD;

    test(`Consistent: "${prompt.substring(0, 40)}..."`, async ({ request }) => {
      const responses: string[] = [];

      for (let i = 0; i < RUNS_PER_PROMPT; i++) {
        const { content } = await sendChatRequest(request, prompt);
        responses.push(content);
        console.log(`  Run ${i + 1}: ${content.substring(0, 80)}...`);
      }

      // Compare all pairs and log to similarity distribution
      const similarities: number[] = [];
      for (let i = 0; i < responses.length; i++) {
        for (let j = i + 1; j < responses.length; j++) {
          const combined = textSimilarity(responses[i], responses[j]);
          const wordSim = wordOverlapSimilarity(responses[i], responses[j]);
          similarities.push(combined);

          // Log for calibration — the summary prints distribution stats
          summary.logSimilarity(combined);

          console.log(
            `  [run ${i + 1} vs ${j + 1}] word: ${pct(wordSim)}, combined: ${pct(combined)}`
          );
        }
      }

      const minSim = Math.min(...similarities);
      const avgSim = similarities.reduce((a, b) => a + b, 0) / similarities.length;

      console.log(`  Avg similarity: ${pct(avgSim)}`);
      console.log(`  Min similarity: ${pct(minSim)} (threshold: ${pct(minThreshold)})`);

      // Record for global summary (includes which threshold was used)
      summary.recordConsistency({
        prompt,
        avgSimilarity: avgSim,
        minSimilarity: minSim,
        threshold: minThreshold,
        passed: minSim >= minThreshold,
      });

      expect(
        minSim,
        `Responses too different (min: ${pct(minSim)}, threshold: ${pct(minThreshold)}). Agent may be inconsistent.`
      ).toBeGreaterThanOrEqual(minThreshold);
    });
  }

  // Print the full summary after consistency tests
  test.afterAll(() => {
    summary.print();
  });
});

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}
