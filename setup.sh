#!/usr/bin/env bash
set -euo pipefail

echo "============================================"
echo " LangSmith AI QA POC - Setup Script"
echo " (macOS / Linux)"
echo "============================================"
echo ""

# -----------------------------------------------
# Check Python is installed
# -----------------------------------------------
if command -v python3 &>/dev/null; then
    PYTHON=python3
elif command -v python &>/dev/null; then
    PYTHON=python
else
    echo "[ERROR] Python is not installed or not in PATH."
    echo "Please install Python 3.11+ from https://www.python.org/downloads/"
    exit 1
fi

PY_VERSION=$($PYTHON --version 2>&1)
echo "Found $PY_VERSION"

# -----------------------------------------------
# 1. Create virtual environment
# -----------------------------------------------
echo ""
echo "[1/4] Creating virtual environment..."
if [ ! -d "ls-academy" ]; then
    $PYTHON -m venv ls-academy
    echo "       Virtual environment created."
else
    echo "       Virtual environment already exists, skipping."
fi

# -----------------------------------------------
# 2. Activate virtual environment
# -----------------------------------------------
echo "[2/4] Activating virtual environment..."
# shellcheck disable=SC1091
source ls-academy/bin/activate

# -----------------------------------------------
# 3. Install Python dependencies
# -----------------------------------------------
echo "[3/4] Installing Python dependencies..."
pip install --upgrade pip --quiet
pip install -r requirements.txt --quiet
pip install langchain-huggingface sentence-transformers --quiet
echo "       Python dependencies installed."

# -----------------------------------------------
# 3b. Install Playwright (TypeScript API tests)
# -----------------------------------------------
echo "[3b/4] Setting up Playwright tests..."
if [ -f "playwright/package.json" ]; then
    if command -v npm &>/dev/null; then
        (cd playwright && npm install)
        echo "       Playwright dependencies installed."
    else
        echo "       [WARNING] npm not found. Install Node.js to run Playwright tests."
        echo "       macOS:  brew install node"
        echo "       Linux:  https://nodejs.org/en/download/"
    fi
else
    echo "       Playwright folder not found, skipping."
fi

# -----------------------------------------------
# 4. Check .env file
# -----------------------------------------------
echo "[4/4] Checking environment configuration..."
if [ ! -f ".env" ]; then
    if [ -f ".env.example" ]; then
        cp .env.example .env
        echo ""
        echo "============================================"
        echo " ACTION REQUIRED: Edit your .env file"
        echo "============================================"
        echo " 1. Open .env in a text editor"
        echo " 2. Replace \"your-github-pat-here\" with your GitHub PAT"
        echo "    Get one at: https://github.com/settings/tokens"
        echo " 3. Replace the LANGSMITH_API_KEY with yours"
        echo "    Get one at: https://smith.langchain.com"
        echo "============================================"
    else
        echo "[WARNING] No .env.example found. Create a .env file manually."
    fi
else
    echo "       .env file found."
fi

echo ""
echo "============================================"
echo " Setup complete!"
echo "============================================"
echo ""
echo " To start working:"
echo "   1. Make sure .env has your tokens"
echo "   2. Run: source ls-academy/bin/activate"
echo "   3. Open VS Code: code ."
echo "   4. Open notebooks in notebooks/ folder"
echo ""
echo " POC notebook: notebooks/poc/ai_qa_evaluation.ipynb"
echo ""
echo " Playwright API tests:"
echo "   cd playwright"
echo "   export GITHUB_TOKEN=your-pat-here"
echo "   npx playwright test"
echo "============================================"
