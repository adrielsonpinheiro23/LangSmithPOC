"""
POC: AI Chat Agent Testing with LangSmith
==========================================
Shared app module — LLM call function used by the evaluation notebook.
Uses GitHub Models (free with Copilot) for chat + local HuggingFace for embeddings.
"""

import os
from langsmith import traceable
from openai import OpenAI
from typing import List

MODEL_NAME = "gpt-4o-mini"
MODEL_PROVIDER = "github"
APP_VERSION = 1.0

# GitHub Models endpoint (OpenAI-compatible, free with GitHub Copilot)
client = OpenAI(
    base_url="https://models.inference.ai.azure.com",
    api_key=os.environ.get("GITHUB_TOKEN"),
)


@traceable(
    run_type="llm",
    metadata={"ls_provider": MODEL_PROVIDER, "ls_model_name": MODEL_NAME},
)
def call_llm(messages: List[dict], temperature: float = 0.0) -> str:
    """Call the LLM and return the text response."""
    response = client.chat.completions.create(
        model=MODEL_NAME,
        messages=messages,
        temperature=temperature,
    )
    return response.choices[0].message.content


@traceable(run_type="chain")
def ask_agent(question: str, system_prompt: str = None) -> str:
    """Send a question to the AI agent and return its answer."""
    if system_prompt is None:
        system_prompt = (
            "You are a helpful assistant. Answer questions accurately and concisely."
        )
    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": question},
    ]
    return call_llm(messages)
