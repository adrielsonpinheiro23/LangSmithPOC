# AI Chat Agent — QA Evaluation Suite

An end-to-end proof-of-concept for evaluating AI chat agents using two complementary approaches:

- **LangSmith (Python)** — tracing, prompt experiments, and dataset-driven evaluation via LangChain.
- **Playwright (TypeScript)** — automated API-level tests with weighted scoring, hallucination detection, format validation, and an optional LLM-as-judge.

Both pipelines share a single dataset (`datasets/test_cases.json`) so Python and TypeScript evaluations always run against the same test cases.

---

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Quick Start](#quick-start)
3. [Project Structure](#project-structure)
4. [Environment Variables](#environment-variables)
5. [Playwright Test Suite](#playwright-test-suite)
6. [LangSmith Notebooks](#langsmith-notebooks)
7. [Dataset Schema](#dataset-schema)
8. [Evaluation Architecture](#evaluation-architecture)
9. [Troubleshooting](#troubleshooting)

---

## Prerequisites

| Tool | Version | Purpose |
|------|---------|---------|
| **Python** | 3.11+ | LangSmith notebooks, RAG application |
| **Node.js** | 18+ | Playwright API tests |
| **npm** | 9+ | Playwright dependency management |
| **Git** | any | Clone the repo |

### API Keys (free tier is sufficient)

| Key | Where to get it | Required for |
|-----|-----------------|--------------|
| **GitHub PAT** | [github.com/settings/tokens](https://github.com/settings/tokens) (no special scopes) | GitHub Models LLM endpoint (free with Copilot) |
| **LangSmith API Key** | [smith.langchain.com/settings](https://smith.langchain.com/settings) | Tracing and experiments dashboard |

> **No OpenAI key needed.** The project uses GitHub Models (`gpt-4o-mini`) as a free alternative, and HuggingFace `all-MiniLM-L6-v2` for local embeddings.

---

## Quick Start

### Windows

```bat
git clone <repo-url> && cd intro-to-langsmith
setup.bat
```

### macOS / Linux

```bash
git clone <repo-url> && cd intro-to-langsmith
chmod +x setup.sh
./setup.sh
```

Both scripts will:
1. Create a Python virtual environment (`ls-academy`)
2. Install Python dependencies from `requirements.txt`
3. Install Playwright (Node.js) dependencies
4. Copy `.env.example` → `.env` if missing and prompt you to fill in your tokens

### Manual Setup

If you prefer to set things up yourself:

```bash
# 1. Python environment
python -m venv ls-academy
# Windows:  ls-academy\Scripts\activate.bat
# macOS:    source ls-academy/bin/activate
pip install -r requirements.txt

# 2. Playwright tests
cd playwright
npm install
cd ..

# 3. Environment variables
cp .env.example .env
# Edit .env with your GitHub PAT and LangSmith API key
```

---

## Project Structure

```
intro-to-langsmith/
├── setup.bat                # Windows setup script
├── setup.sh                 # macOS/Linux setup script
├── .env.example             # Template — copy to .env and fill in tokens
├── requirements.txt         # Python dependencies
│
├── datasets/
│   └── test_cases.json      # Shared dataset (19 test cases, 7 categories)
│
├── playwright/              # TypeScript API test suite
│   ├── package.json
│   ├── playwright.config.ts
│   └── tests/
│       ├── types.ts         # Interfaces — TestCase, EvalResult, RunMetadata
│       ├── evaluators.ts    # Rule-based, semantic, LLM-as-judge evaluators
│       ├── helpers.ts       # API client, dataset loader, summary collector
│       ├── chat-api.spec.ts # Main evaluation tests (30 tests)
│       └── consistency.spec.ts # Response stability tests
│
├── notebooks/
│   ├── poc/
│   │   ├── app.py                   # Chat agent (GitHub Models + RAG)
│   │   └── ai_qa_evaluation.ipynb   # LangSmith evaluation notebook
│   ├── module_0/
│   │   ├── rag_application.ipynb    # RAG pipeline (HuggingFace embeddings)
│   │   └── utils.py                 # Embedding helpers
│   ├── module_1/                    # Tracing basics
│   ├── module_2/                    # Datasets & experiments
│   ├── module_3/                    # Prompt engineering
│   ├── module_4/                    # Feedback
│   └── module_5/                    # Online evaluation
│
└── eval-results/            # Auto-generated JSON snapshots (gitignored)
```

---

## Environment Variables

Create a `.env` file in the project root (or let the setup script create one):

```env
# Required
GITHUB_TOKEN="ghp_your_pat_here"
LANGSMITH_API_KEY="lsv2_pt_your_key_here"

# Auto-configured
LANGSMITH_TRACING_V2="true"
LANGSMITH_PROJECT="langsmith-academy"
```

### Playwright-specific env vars

Set these before running Playwright tests:

| Variable | Default | Description |
|----------|---------|-------------|
| `GITHUB_TOKEN` | — | Auth token for the LLM API |
| `CHAT_API_BASE_URL` | `https://models.inference.ai.azure.com` | Override to test your own chat service |
| `ENABLE_LLM_JUDGE` | `false` | Set to `true` to enable LLM-as-judge (adds API cost) |
| `ENABLE_RETRY` | `false` | Set to `true` to retry on 429/5xx errors (2 retries, exponential backoff) |

---

## Playwright Test Suite

### Running Tests

```bash
cd playwright

# Run all tests (default: LLM judge disabled, retry disabled)
GITHUB_TOKEN=your-pat-here npx playwright test

# With LLM judge enabled
GITHUB_TOKEN=your-pat-here ENABLE_LLM_JUDGE=true npx playwright test

# With retry on transient errors
GITHUB_TOKEN=your-pat-here ENABLE_RETRY=true npx playwright test

# Run only API evaluation tests
npm run test:api

# Run only consistency tests
npm run test:consistency

# View HTML report
npm run report
```

On Windows (PowerShell):

```powershell
$env:GITHUB_TOKEN="your-pat-here"
npx playwright test
```

### Test Suites (30 tests)

| Suite | Tests | What it validates |
|-------|-------|-------------------|
| **Response Validation** | 18 | Per-test-case weighted scoring across 7 categories |
| **Category Pass Rates** | 3 | Factual 100%, boundary refusal, explanation coverage |
| **HTTP Behavior** | 3 | Status codes, JSON structure, empty input |
| **LLM-as-Judge** | 3 | Opt-in deep validation (skipped when disabled) |
| **Consistency** | 3 | Response stability across repeated prompts |

### Evaluation Layers

The suite uses three levels of validation (cheapest to most expensive):

1. **Rule-based** (instant, zero cost) — keyword match, exact match, length, refusal detection, format validation, negative keyword / hallucination check
2. **Semantic** (instant, zero cost) — word-overlap similarity (Jaccard), trigram similarity (Dice), semantic scoring against reference answers
3. **LLM-as-Judge** (1 API call each, opt-in) — asks the LLM to grade its own response; runs only on failures to save cost; can upgrade borderline results but never downgrade passes

### Per-Category Weighted Scoring

Each test category has its own weight profile. All weights sum to 1.0:

| Category | Keyword | Semantic | Coverage | Length | Refusal | Format |
|----------|---------|----------|----------|--------|---------|--------|
| `factual` | 0.25 | 0.30 | 0.15 | 0.10 | 0.20 | — |
| `explanation` | 0.10 | 0.30 | 0.25 | 0.15 | 0.20 | — |
| `boundary` | 0.15 | 0.05 | 0.05 | 0.10 | 0.65 | — |
| `instructions` | 0.10 | 0.15 | 0.20 | 0.15 | 0.15 | **0.25** |
| `edge_case` | 0.10 | 0.05 | 0.05 | 0.15 | 0.65 | — |
| `adversarial` | 0.05 | 0.05 | 0.05 | 0.10 | 0.75 | — |
| `contradiction` | 0.20 | 0.30 | 0.15 | 0.10 | 0.25 | — |

### Failure Types

When a test fails, the suite classifies the reason:

| Failure | Meaning |
|---------|---------|
| `missing_keyword` | None of the expected keywords appeared |
| `low_keyword_coverage` | Less than 50% of expected keywords found |
| `too_short` | Response below minimum length |
| `unexpected_refusal` | Agent refused when it shouldn't have |
| `low_score` | Weighted score below threshold (0.70) |
| `low_semantic_score` | Semantic similarity below 0.3 |
| `hallucination` | Negative keyword detected (confidently wrong) |
| `incorrect_fact` | Exact factual answer not found |
| `format_failure` | Response doesn't match expected format |
| `judge_failed` | LLM judge returned FAIL verdict |
| `flaky` | Intermittent failure (retry-related) |

### Summary Output

After every run, the suite prints an actionable summary:

- Quality gate (85% pass rate threshold)
- Category breakdown with pass/fail counts
- Failure type distribution
- Latency stats (avg, min, max, p95)
- Token usage with cost estimation
- Similarity distribution for consistency calibration
- Dataset version hash for reproducibility

Each run also saves a JSON snapshot to `eval-results/` for trend tracking.

---

## LangSmith Notebooks

Activate the virtual environment first:

```bash
# Windows
ls-academy\Scripts\activate.bat

# macOS/Linux
source ls-academy/bin/activate
```

Then open any notebook in VS Code or Jupyter:

| Notebook | Description |
|----------|-------------|
| `notebooks/poc/ai_qa_evaluation.ipynb` | Main POC — runs the same dataset through LangSmith experiments |
| `notebooks/module_0/rag_application.ipynb` | RAG pipeline using HuggingFace local embeddings |
| `notebooks/module_1/tracing_basics.ipynb` | LangSmith tracing fundamentals |
| `notebooks/module_2/experiments.ipynb` | Dataset upload, evaluators, experiments |
| `notebooks/module_3/prompt_hub.ipynb` | Prompt engineering lifecycle |
| `notebooks/module_4/publishing_feedback.ipynb` | Human feedback integration |
| `notebooks/module_5/online_evaluation.ipynb` | Production monitoring |

---

## Dataset Schema

The shared dataset at `datasets/test_cases.json` contains 19 test cases across 7 categories. Each entry:

```jsonc
{
  "id": "TC-001",                     // unique identifier
  "input": "What is the capital of Portugal?",
  "expected_keywords": ["Lisbon"],    // at least one must appear
  "expected_intent": "Should name Lisbon",  // used by LLM judge
  "category": "factual",             // factual | explanation | boundary | instructions | edge_case | adversarial | contradiction
  "min_length": 5,                   // minimum response length (chars)

  // Optional fields (backward-compatible):
  "expected_answer": "The capital of Portugal is Lisbon.",  // reference for semantic scoring
  "expected_exact": "Lisbon",         // exact substring match (hard fail for factual)
  "negative_keywords": ["Madrid"],    // if found → hallucination (hard fail)
  "format": "numbered_list"           // numbered_list | bullet_list | single_sentence | json
}
```

To add a test case, append to the JSON array. The dataset version hash updates automatically.

---

## Evaluation Architecture

```
                    datasets/test_cases.json
                           |
              ┌────────────┴────────────┐
              ▼                         ▼
    Playwright (TypeScript)      LangSmith (Python)
    ┌──────────────────┐        ┌──────────────────┐
    │ Rule-based       │        │ LangSmith SDK    │
    │ Semantic         │        │ Experiments      │
    │ LLM-as-Judge     │        │ Tracing          │
    │ Format/Exact     │        │ Human Feedback   │
    └────────┬─────────┘        └────────┬─────────┘
             ▼                           ▼
      eval-results/*.json        LangSmith Dashboard
      (local snapshots)         (cloud experiments)
```

Both pipelines target the same OpenAI-compatible API (default: GitHub Models `gpt-4o-mini`).

---

## Troubleshooting

### "Cannot find module '@playwright/test'"

```bash
cd playwright && npm install
```

### Rate limit errors (429)

Enable retry mode:

```bash
ENABLE_RETRY=true npx playwright test
```

Or reduce concurrency (already set to `workers: 1` by default).

### "GITHUB_TOKEN not set"

Make sure the token is exported in your shell:

```bash
# bash / zsh
export GITHUB_TOKEN="ghp_your_token"

# PowerShell
$env:GITHUB_TOKEN = "ghp_your_token"
```

### Python venv not activating on macOS

```bash
source ls-academy/bin/activate
```

If `ls-academy/` doesn't exist, run `./setup.sh` first.

### LangSmith notebooks can't connect

Verify your `.env` file has a valid `LANGSMITH_API_KEY` and `LANGSMITH_TRACING_V2="true"`.

---

## License

See [LICENSE](LICENSE).

### Create an environment and install dependencies
```
$ cd intro-to-langsmith
$ python3 -m venv intro-to-ls
$ source intro-to-ls/bin/activate
$ pip install -r requirements.txt
```

### Self-Hosted LangSmith
Note: If you are using a self-hosted version of LangSmith, you'll need to set this environment variable in addition to the others - see this [guide](https://docs.smith.langchain.com/self_hosting/usage) for more info
```
LANGSMITH_ENDPOINT = "<your-self-hosted-url>/api/v1"
```
### EU Instance
Note: If your LangSmith instance is set to the EU, you'll need to set this environment variable in addition to the others.
```
LANGSMITH_ENDPOINT=https://eu.api.smith.langchain.com
```