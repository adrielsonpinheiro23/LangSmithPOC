@echo off
echo ============================================
echo  LangSmith AI QA POC - Setup Script
echo  (Windows)
echo  For macOS/Linux, run: ./setup.sh
echo ============================================
echo.

:: Check Python is installed
python --version >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Python is not installed or not in PATH.
    echo Please install Python 3.11+ from https://www.python.org/downloads/
    pause
    exit /b 1
)

:: Create virtual environment
echo [1/4] Creating virtual environment...
if not exist "ls-academy" (
    python -m venv ls-academy
    echo       Virtual environment created.
) else (
    echo       Virtual environment already exists, skipping.
)

:: Activate virtual environment
echo [2/4] Activating virtual environment...
call ls-academy\Scripts\activate.bat

:: Install dependencies
echo [3/4] Installing dependencies...
pip install -r requirements.txt
pip install langchain-huggingface sentence-transformers
echo       Python dependencies installed.

:: Install Playwright (TypeScript API tests)
echo [3b/4] Setting up Playwright tests...
if exist "playwright\package.json" (
    cd playwright
    where npm >nul 2>&1
    if %errorlevel% equ 0 (
        npm install
        echo       Playwright dependencies installed.
    ) else (
        echo       [WARNING] npm not found. Install Node.js to run Playwright tests.
    )
    cd ..
) else (
    echo       Playwright folder not found, skipping.
)

:: Check .env file
echo [4/4] Checking environment configuration...
if not exist ".env" (
    if exist ".env.example" (
        copy .env.example .env
        echo.
        echo ============================================
        echo  ACTION REQUIRED: Edit your .env file
        echo ============================================
        echo  1. Open .env in a text editor
        echo  2. Replace "your-github-pat-here" with your GitHub PAT
        echo     Get one at: https://github.com/settings/tokens
        echo  3. Replace the LANGSMITH_API_KEY with yours
        echo     Get one at: https://smith.langchain.com
        echo ============================================
    ) else (
        echo [WARNING] No .env.example found. Create a .env file manually.
    )
) else (
    echo       .env file found.
)

echo.
echo ============================================
echo  Setup complete!
echo ============================================
echo.
echo  To start working:
echo    1. Make sure .env has your tokens
echo    2. Run: ls-academy\Scripts\activate.bat
echo    3. Open VS Code: code .
echo    4. Open notebooks in notebooks\ folder
echo.
echo  POC notebook: notebooks\poc\ai_qa_evaluation.ipynb
echo.
echo  Playwright API tests:
echo    cd playwright
echo    set GITHUB_TOKEN=your-pat-here
echo    npx playwright test
echo.
echo  On macOS/Linux run setup.sh instead of setup.bat
echo ============================================
pause
