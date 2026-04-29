# SyntaxSlayer

🗡️ SyntaxSlayer - Context-Aware Documentation Generator | Auto-generate docstrings & README from any codebase using AI | Supports Python, JS, TS | Push docs directly to GitHub | Built with FastAPI + React + Groq (Llama 3.1)

## Stack

- Backend: FastAPI + Python
- Frontend: React (Vite)
- LLM: OpenAI GPT API

## Features

- Upload a `.zip` project archive
- Parse and extract `.py` and `.js` source files
- Python symbol extraction using `ast` for classes/functions
- JavaScript symbol extraction using regex and brace-aware block parsing
- Generate docstrings for every extracted symbol using OpenAI with module context and dependencies
- Auto-generate `README.md` based on project structure and symbols
- View generated docs in a dark-themed UI with copy and ZIP download actions

## Project Structure

- `backend/main.py` FastAPI API and processing logic
- `backend/requirements.txt` Python dependencies
- `frontend/src/App.jsx` Single-page React UI
- `frontend/src/styles.css` Dark theme styling

## Run Backend

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
set OPENAI_API_KEY=your_openai_key_here
uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

## Run Frontend

```bash
cd frontend
copy .env.example .env
npm install
npm run dev
```

## API Endpoints

- `POST /upload` - accepts ZIP file and starts generation
- `GET /results/{job_id}` - returns current job status and docs
- `GET /results/{job_id}/download` - downloads generated docs bundle as ZIP

