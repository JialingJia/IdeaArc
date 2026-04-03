# IdeaTracker — Environment Setup

## Prerequisites

| Tool | Version used | Install |
|---|---|---|
| Python | 3.9.x | [python.org](https://www.python.org/downloads/) |
| Node.js | 25.x | [nodejs.org](https://nodejs.org/) |
| npm | 11.x | Bundled with Node |
| git | Any | [git-scm.com](https://git-scm.com/) |

> **Python 3.10+ will NOT work** — the backend runs on Python 3.9 and the type hints are written for 3.9 compatibility.

---

## Clone the repo

```bash
git clone https://github.com/YOUR_USERNAME/IdeaTracker.git
cd IdeaTracker
```

---

## Backend setup

```bash
cd backend

# 1. Create a virtual environment with Python 3.9 explicitly
python3.9 -m venv venv

# 2. Activate it
source venv/bin/activate          # macOS / Linux
# venv\Scripts\activate           # Windows

# 3. Install all dependencies
pip install \
  flask flask-cors \
  langchain==0.3.27 langchain-openai==0.3.35 langchain-community==0.3.31 \
  langchain-core==0.3.83 langgraph==0.6.11 langgraph-prebuilt==0.6.5 \
  arxiv==2.4.1 requests python-dotenv openai
```

### Environment variables

Create `backend/.env` (this file is gitignored — never commit it):

```
LITELLM_API_KEY=your_api_key_here
```

The LLM is served via a LiteLLM-compatible endpoint:
- **Model:** `Qwen3-32B-SC`
- **Base URL:** `https://ai.tejas.tacc.utexas.edu/v1`
- **Auth:** Bearer token via `LITELLM_API_KEY`

### Start the backend

```bash
# Inside /backend with venv active
python app.py
# → Running on http://localhost:5001
```

---

## Frontend setup

```bash
# From the project root
npm install

# Start the Vite dev server
npm run dev
# → Running on http://localhost:5173
```

---

## Verify it's working

1. Open `http://localhost:5173` — you should see the canvas
2. Check the API is reachable:
   ```bash
   curl http://localhost:5001/api/graph
   # → {"byType": {}, "totalEdges": 0, "totalNodes": 0}
   ```
3. Try any idea operation — the node toolbar appears when you double-click a node

---

## Inspect the Knowledge Graph (live)

```bash
# Full graph (nodes + edges)
curl http://localhost:5001/api/graph/detail | python3 -m json.tool

# Subgraph from a specific node
curl "http://localhost:5001/api/graph/node/<node-uuid>"

# Watch it grow in real time (refreshes every 3s)
watch -n 3 'curl -s http://localhost:5001/api/graph | python3 -m json.tool'
```

---

## Project structure

```
IdeaTracker/
├── backend/
│   ├── app.py                # Flask API — unified /api/agent endpoint
│   ├── knowledge_graph.py    # In-memory per-canvas Knowledge Graph
│   └── .env                  # (gitignored) API keys
├── src/
│   ├── App.tsx               # Root layout + React Flow canvas
│   ├── components/
│   │   ├── IdeaNode.tsx      # Node card component + Tiptap editor
│   │   └── Modals.tsx        # All operation side panels
│   ├── store/
│   │   ├── useStore.ts       # Zustand canvas state
│   │   └── useUiStore.ts     # UI / modal state
│   ├── types.ts              # Shared TypeScript types
│   └── index.css             # Global styles
├── .gitignore
├── architecture.md           # System design document
├── package.json
└── vite.config.ts
```

---

## Common issues

| Problem | Fix |
|---|---|
| `TypeError: unsupported operand type(s) for \|` | Wrong Python version — must use **Python 3.9** |
| `LITELLM_API_KEY not set` | Create `backend/.env` — see above |
| CORS errors in browser | Make sure the Flask server is running on port **5001** |
| `npm run dev` port conflict | Vite defaults to 5173; change in `vite.config.ts` if needed |
| ArXiv timeout on first distill | Expected — background search runs async; suggestions still appear immediately |
