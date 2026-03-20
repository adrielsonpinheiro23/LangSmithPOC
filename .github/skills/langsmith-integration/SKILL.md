# LangSmith Integration Skill

---
name: langsmith-integration
description: Configure and use LangSmith for AI tracing, experiments, datasets, and feedback. Use when setting up LangSmith projects, running evaluations via Python SDK, uploading datasets, viewing traces, or bridging Playwright results with LangSmith experiments.
---

## Overview

This skill covers LangSmith integration for AI observability:

- **Tracing**: Automatic trace capture for LangChain/LangGraph runs
- **Experiments**: Dataset-driven evaluation with custom evaluators
- **Datasets**: Upload, version, and manage evaluation datasets
- **Feedback**: Human-in-the-loop and programmatic feedback
- **Bridge**: Connect Playwright local results → LangSmith cloud

## Environment Setup

### Required Environment Variables

```env
LANGSMITH_API_KEY="lsv2_pt_your_key_here"
LANGSMITH_TRACING_V2="true"
LANGSMITH_PROJECT="ai-qa-poc"
```

### Python Activation

```bash
# Windows
ls-academy\Scripts\activate.bat

# macOS/Linux
source ls-academy/bin/activate
```

### Verify Connection

```python
from langsmith import Client
client = Client()
# Should not raise — confirms API key works
projects = list(client.list_projects())
```

## Project Architecture

### Notebooks

| Notebook | LangSmith Feature |
|----------|------------------|
| `notebooks/poc/ai_qa_evaluation.ipynb` | Experiments with shared dataset |
| `notebooks/module_0/rag_application.ipynb` | Traced RAG pipeline |
| `notebooks/module_1/tracing_basics.ipynb` | Tracing fundamentals |
| `notebooks/module_2/experiments.ipynb` | Dataset + evaluator setup |
| `notebooks/module_3/prompt_hub.ipynb` | Prompt versioning |
| `notebooks/module_4/publishing_feedback.ipynb` | Feedback API |
| `notebooks/module_5/online_evaluation.ipynb` | Production monitoring |

### Chat Agent (app.py)

```python
# notebooks/poc/app.py — GitHub Models + RAG
# Uses: gpt-4o-mini via GitHub Models endpoint
# Embeddings: HuggingFace all-MiniLM-L6-v2 (local, no API)
# Vector store: SKLearnVectorStore (parquet)
```

## Experiment Patterns

### Basic Experiment

```python
from langsmith import Client
from langsmith.evaluation import evaluate

client = Client()

# 1. Upload dataset (same JSON used by Playwright)
import json
with open("datasets/test_cases.json") as f:
    test_cases = json.load(f)

dataset = client.create_dataset("ai-eval-suite")
for tc in test_cases:
    client.create_example(
        inputs={"input": tc["input"]},
        outputs={
            "expected_keywords": tc["expected_keywords"],
            "expected_intent": tc["expected_intent"],
            "expected_answer": tc.get("expected_answer", ""),
        },
        dataset_id=dataset.id,
    )

# 2. Define target function
def chat_agent(inputs: dict) -> dict:
    # Call your chat API
    response = call_chat_api(inputs["input"])
    return {"output": response}

# 3. Run experiment
results = evaluate(
    chat_agent,
    data="ai-eval-suite",
    evaluators=[keyword_evaluator, semantic_evaluator],
    experiment_prefix="v1-baseline",
)
```

### Custom Evaluators (Mirroring Playwright)

```python
from langsmith.evaluation import EvaluationResult

def keyword_evaluator(run, example):
    """Mirrors Playwright's containsKeyword evaluator."""
    output = run.outputs.get("output", "").lower()
    keywords = example.outputs.get("expected_keywords", [])
    
    if not keywords:
        found = 1.0 if output.strip() else 0.0
    else:
        found = sum(1 for kw in keywords if kw.lower() in output) / len(keywords)
    
    return EvaluationResult(key="keyword_coverage", score=found)

def semantic_evaluator(run, example):
    """Simplified mirror of Playwright's semantic scoring.
    
    NOTE: Playwright now uses LLM-based NLI (entailment/contradiction/neutral)
    as its primary semantic signal via evaluateNLI() + extractFinalAnswer().
    This Jaccard-based version is a lightweight approximation for LangSmith.
    For full NLI parity, use an LLM evaluator in LangSmith instead.
    """
    output = run.outputs.get("output", "")
    reference = example.outputs.get("expected_answer", "")
    
    if not reference:
        return EvaluationResult(key="semantic", score=None)
    
    out_words = set(output.lower().split()) - {"a", "an", "the", "is", "of"}
    ref_words = set(reference.lower().split()) - {"a", "an", "the", "is", "of"}
    
    if not out_words or not ref_words:
        return EvaluationResult(key="semantic", score=0.0)
    
    jaccard = len(out_words & ref_words) / len(out_words | ref_words)
    return EvaluationResult(key="semantic", score=jaccard)

def hallucination_evaluator(run, example):
    """Mirrors Playwright's hasNegativeKeyword evaluator."""
    output = run.outputs.get("output", "").lower()
    negatives = example.outputs.get("negative_keywords", [])
    
    if not negatives:
        return EvaluationResult(key="hallucination", score=1.0)
    
    has_hallucination = any(neg.lower() in output for neg in negatives)
    return EvaluationResult(key="hallucination", score=0.0 if has_hallucination else 1.0)
```

### Pairwise Experiments

Compare two model configurations side by side:

```python
results_a = evaluate(chat_agent_v1, data="ai-eval-suite", experiment_prefix="v1")
results_b = evaluate(chat_agent_v2, data="ai-eval-suite", experiment_prefix="v2")
# Compare in LangSmith dashboard: Experiments → Pairwise view
```

## Feedback API

### Posting Playwright Results to LangSmith

Bridge pattern — take `eval-results/*.json` snapshots and post as feedback:

> **Note:** Playwright snapshots now include `nliAudit` data (agreement rate, judge impact rate, contested count). Include this in feedback metadata for LangSmith dashboard correlation.

```python
import json
from langsmith import Client

client = Client()

with open("eval-results/run-latest.json") as f:
    snapshot = json.load(f)

for result in snapshot["results"]:
    client.create_feedback(
        run_id=None,  # or link to a traced run
        key="playwright-score",
        score=result["score"],
        comment=f"Failures: {', '.join(result.get('failures', []))}",
    )
```

## Tracing Configuration

### Automatic Tracing

Any LangChain/LangGraph call is automatically traced when env vars are set:

```python
# This is automatically traced
from langchain_openai import ChatOpenAI
llm = ChatOpenAI(model="gpt-4o-mini")
response = llm.invoke("What is the capital of France?")
# → Visible in LangSmith dashboard under your project
```

### Manual Trace Decoration

```python
from langsmith import traceable

@traceable(name="custom-evaluation")
def evaluate_response(prompt: str, response: str) -> dict:
    # Your evaluation logic
    return {"score": 0.85, "passed": True}
```

## Best Practices

- **Same dataset** for both Playwright and LangSmith — `datasets/test_cases.json`
- **Dataset versioning** via SHA-256 hash (Playwright tracks this in RunMetadata)
- **Experiment naming**: Use prefixes like `v1-baseline`, `v2-new-weights`
- **Don't duplicate evaluators** — keep Playwright as source of truth, mirror in Python
- **Use feedback API** to close the loop between Playwright runs and LangSmith
- **NLI divergence** — Playwright uses LLM-based NLI (gpt-4o-mini); LangSmith Python evaluators use Jaccard approximation. For production parity, implement an NLI evaluator in Python using the same entailment prompt from `evaluators.ts`
