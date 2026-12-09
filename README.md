# IdeaArc: Thinking Moves for Research Ideation

Researchers increasingly use AI to brainstorm ideas. Creativity research and cognitive science, meanwhile, have spent decades studying how people come up with good ideas and which strategies help. This project connects the two. It builds **theory-driven, interactive AI "skills"** that plug into an ordinary chat agent.

When researchers type a slash (`/`) in the chat, they can call one of **seven ideation scaffolds**. Each scaffold is a different thinking move:

| Move | What it does | Rooted in |
|---|---|---|
| **Frame** | Turns a fuzzy observation into a sharp problem statement | Problem finding and framing ([Getzels & Csikszentmihalyi, 1976](https://openlibrary.org/works/OL6907116W); [Schön, 1983](https://doi.org/10.4324/9781315237473); [Dorst, 2011](https://doi.org/10.1016/j.destud.2011.07.006)) |
| **Elaborate** | Adds concrete detail to a thin point, backed by real papers | Elaboration in divergent thinking ([Guilford, 1967](https://openlibrary.org/works/OL4540816W); [Torrance, 1966](https://openlibrary.org/works/OL2800899W)) |
| **Associate** | Links the idea to concepts and analogies from other fields | Associative creativity ([Mednick, 1962](https://doi.org/10.1037/h0048850); [Koestler, 1964](https://openlibrary.org/works/OL15860364W); [Gentner, 1983](https://doi.org/10.1207/s15516709cog0702_3); [Boden, 1990](https://doi.org/10.4324/9780203508527)) |
| **Think outside the box** | Questions a core assumption and offers a bold reframe | Lateral thinking ([De Bono, 1967](https://openlibrary.org/works/OL675438W); [Duncker, 1945](https://doi.org/10.1037/h0093599); [Boden, 1990](https://doi.org/10.4324/9780203508527)) |
| **Decompose** | Breaks a broad concept into sharper parts | Analytic decomposition ([Simon, 1969](https://doi.org/10.7551/mitpress/12107.001.0001); [Bloom, 1956](https://openlibrary.org/works/OL8402087W)) |
| **Critique** | Tests the idea for novelty, feasibility, and impact | Falsification and evaluation ([Popper, 1963](https://doi.org/10.4324/9780203538074); [Wallas, 1926](https://openlibrary.org/works/OL1117716W)) |
| **Synthesize** | Merges several threads into one stronger idea | Conceptual blending ([Fauconnier & Turner, 2002](https://openlibrary.org/works/OL16979359W)) |

Full references are listed at the [end of this page](#references).

The first four are **divergent** moves (they open up the space of ideas). The last three are **convergent** moves (they narrow it down).

## Demo

A short demo of the tool:

<video src="demo-speedup.mp4" controls width="100%"></video>

## Study purpose

With this tool, we want to learn:

1. Which thinking moves researchers already do on their own.
2. Which moves they rarely practice.
3. Which moves they naturally hand off to AI.
4. How these skills can support their ideation.

To study this, the app offers two ways of working (a **chat** and a **document editor**) and two conditions (**with scaffolds** and a **plain** baseline with no scaffolds). This lets us compare how people ideate with and without the thinking moves.

## How the tool is built

```
 Browser (React app)                Backend (Flask, Python)          Outside services
 ───────────────────                ───────────────────────          ────────────────
 Chat (with / without scaffolds)   ┐
 Editor (with / without scaffolds) ├──► Chat agent + scaffolds  ────► Your LLM server
 Tutorial                          │    Paper search  ─────────────► OpenAlex, arXiv, Exa
 Idea graph view                   ┘    Idea graph + user data  ───► Firestore
        │
        └── Firebase login + hosting
```

## Setup

### What you need

- Node.js 18 or newer
- Python 3.9 or newer
- A Firebase project (for login and Firestore)
- Access to an LLM server (any OpenAI-compatible server, or Amazon Bedrock)
- API keys for Exa and OpenAlex (for paper search)

### 1. Frontend

```bash
npm install
```

```bash
cp .env.example .env.local
```

Fill in `.env.local` with your Firebase web app settings. `VITE_API_BASE_URL` should point to the backend (`http://localhost:5001` by default).

```bash
npm run dev
```

The app opens at `http://localhost:5173`.

### 2. Backend

```bash
cd backend && python3 -m venv venv && source venv/bin/activate
```

```bash
pip install -r requirements.txt
```

Create `backend/.env`. First, tell the backend which LLM server to use (see "Use your own LLM server" below). Then add the other settings:

```
EXA_API_KEY=...
OpenAlex_Key=...
GOOGLE_APPLICATION_CREDENTIALS=firebase-service-account.json
FIREBASE_AUTH_ENABLED=true
```

Put your Firebase service account file at `backend/firebase-service-account.json`. For quick local testing you can set `FIREBASE_AUTH_ENABLED=false` to skip login checks.

Then start the server:

```bash
python app.py
```

It runs at `http://localhost:5001`. Visit `http://localhost:5001/api/health` to check it is up.

#### Use your own LLM server

The chat agent and all seven scaffolds share one language model. You choose it in `backend/.env`, so you don't need to edit any code.

**Option A: any OpenAI-compatible server.** This works with OpenAI, a university or lab LLM gateway, LiteLLM, vLLM, Ollama, or LM Studio.

```
LLM_PROVIDER=openai
LLM_BASE_URL=https://your-llm-server/v1
LLM_API_KEY=...
LLM_MODEL=your-model-name
```

For example, to use a model running on your own computer with Ollama, set `LLM_BASE_URL=http://localhost:11434/v1` and `LLM_MODEL=qwen3:32b`. You can leave `LLM_API_KEY` empty.

**Option B: Amazon Bedrock.** This is the default if `LLM_PROVIDER` is not set.

```
LLM_PROVIDER=bedrock
LLM_MODEL=us.anthropic.claude-sonnet-4-6
AWS_DEFAULT_REGION=us-east-2
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
```

**Optional settings:** `LLM_MAX_TOKENS` sets the longest reply the model can give (default 8192). `LLM_TEMPERATURE` sets how random replies are; leave it out to use the model's default.

Restart the backend after you change `backend/.env`. The scaffolds work best with a strong model that can call tools, since the chat agent searches for papers on its own.

### 3. Deploy (optional)

`rebuild.sh` deploys the backend to Google Cloud Run and the frontend to Firebase Hosting. Deploy the backend first, then the frontend. You need the `gcloud` and `firebase` command-line tools installed and logged in.

## Future plans

The next step is to package the seven skills as a **browser extension**, so researchers can use them inside the chat tools they already use (such as ChatGPT or Claude) instead of a separate app. Typing `/` in those chats would bring up the same thinking moves. Early work on this lives in a separate `extension` folder alongside this repository.

The skills are also being written as native Claude skills, so they can run inside Claude directly.

## References

For older books that have been reprinted, the link goes to a later edition.

- Bloom, B. S. (Ed.). (1956). *Taxonomy of Educational Objectives, Handbook I: Cognitive Domain*. David McKay. [Link](https://openlibrary.org/works/OL8402087W)
- Boden, M. A. (1990). *The Creative Mind: Myths and Mechanisms*. Weidenfeld & Nicolson. [Link](https://doi.org/10.4324/9780203508527)
- De Bono, E. (1967). *The Use of Lateral Thinking*. Jonathan Cape. [Link](https://openlibrary.org/works/OL675438W)
- Dorst, K. (2011). The core of "design thinking" and its application. *Design Studies*, 32(6), 521–532. [Link](https://doi.org/10.1016/j.destud.2011.07.006)
- Duncker, K. (1945). On problem-solving. *Psychological Monographs*, 58(5). [Link](https://doi.org/10.1037/h0093599)
- Fauconnier, G., & Turner, M. (2002). *The Way We Think: Conceptual Blending and the Mind's Hidden Complexities*. Basic Books. [Link](https://openlibrary.org/works/OL16979359W)
- Gentner, D. (1983). Structure-mapping: A theoretical framework for analogy. *Cognitive Science*, 7(2), 155–170. [Link](https://doi.org/10.1207/s15516709cog0702_3)
- Getzels, J. W., & Csikszentmihalyi, M. (1976). *The Creative Vision: A Longitudinal Study of Problem Finding in Art*. Wiley. [Link](https://openlibrary.org/works/OL6907116W)
- Guilford, J. P. (1967). *The Nature of Human Intelligence*. McGraw-Hill. [Link](https://openlibrary.org/works/OL4540816W)
- Koestler, A. (1964). *The Act of Creation*. Hutchinson. [Link](https://openlibrary.org/works/OL15860364W)
- Mednick, S. A. (1962). The associative basis of the creative process. *Psychological Review*, 69(3), 220–232. [Link](https://doi.org/10.1037/h0048850)
- Popper, K. (1963). *Conjectures and Refutations: The Growth of Scientific Knowledge*. Routledge. [Link](https://doi.org/10.4324/9780203538074)
- Schön, D. A. (1983). *The Reflective Practitioner: How Professionals Think in Action*. Basic Books. [Link](https://doi.org/10.4324/9781315237473)
- Simon, H. A. (1969). *The Sciences of the Artificial*. MIT Press. [Link](https://doi.org/10.7551/mitpress/12107.001.0001)
- Torrance, E. P. (1966). *Torrance Tests of Creative Thinking*. Personnel Press. [Link](https://openlibrary.org/works/OL2800899W)
- Wallas, G. (1926). *The Art of Thought*. Harcourt, Brace. [Link](https://openlibrary.org/works/OL1117716W)
