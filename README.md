# 🌱 IdeaArc: Thinking Moves for Research Ideation

Researchers increasingly use AI to brainstorm ideas. Creativity research and cognitive science, meanwhile, have spent decades studying how people come up with good ideas and which strategies help. This project connects the two. It builds **theory-driven, interactive AI "skills"** that plug into an ordinary chat agent.

When researchers type a slash (`/`) in the chat, or on an empty line in the document editor, they can call one of **seven ideation scaffolds**. Each scaffold is a different thinking move. The first four are **divergent** moves (they open up the space of ideas). The last three are **convergent** moves (they narrow it down).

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

The moves can also run on their own: see [Auto mode](#auto-mode).

## Demo

[![IdeaArc demo](docs/media/demo.gif)](docs/media/demo-speedup.mp4)

## Auto mode

Normally the researcher picks each move and runs it. In **auto mode**, the AI chooses the moves and runs them one after another until the idea holds up. Type `/`, choose **Auto**, and describe an idea. In the chat, it can also carry on with an idea already discussed there.

There are two ways to run it:

- **Auto**: the AI makes every choice.
- **Guided**: the AI still chooses the moves, but the run pauses so the researcher can make the picks inside them, such as which framing to use or which sub-concepts matter. They can also write their own framing or direction, add their own sub-concepts, or hand the remaining picks back to the AI.

Each run follows the same steps:

1. **Find the idea.** Work out which idea the researcher means.
2. **Develop it.** Run only the moves the idea needs, each at most once.
3. **Synthesize.** Write one full version of the idea.
4. **Critique.** Check that version for novelty, relevance, feasibility and specificity.
5. **Repair.** If it falls short on one of these, run a move aimed at that weakness, then synthesize and critique again.

A run ends when all four criteria are met, or when one is still not met after two repairs. The result is the strongest version, which is not always the last one. Each step can be opened to see what it produced, and a run can be stopped at any time.

The researcher has the last word: they can rate the final idea, then keep or discard it. The AI's own verdict stays hidden until they decide, so it can't sway them. In the editor, several runs can work at once while the researcher keeps writing; each run uses the document as it was when the run started.

Auto mode is hidden by default. Open `/chat?auto=1` or `/editor?auto=1` once to turn it on in that browser, and `?auto=0` to hide it again. The **Scaffolding skills** switch must be on too.

## Study purpose

With this tool, we want to learn:

1. Which thinking moves researchers already do on their own.
2. Which moves they rarely practice.
3. Which moves they naturally hand off to AI.
4. How these skills can support their ideation.

To study this, the app offers two ways of working (a **chat** and a **document editor**) and two conditions (**with scaffolds** and a **plain** baseline with no scaffolds). The chat lives at `/chat` and the editor at `/editor`; the **Scaffolding skills** switch at the top of each turns the thinking moves on or off. In the editor, a move's result appears as a labeled block that the researcher keeps or discards. The switch is shared by both, and each logged event records which condition it happened in. This lets us compare how people ideate with and without the thinking moves.

Auto mode extends the tool and is not part of the current study.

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

Auto mode's run loop is in the browser (`src/autoRun.ts`) and calls the same scaffolds a person would. The backend (`backend/services/auto_mode.py`) makes the choices in between: which idea, which move next, which option, and whether the idea is good enough.

## Setup

**You need:** Node.js 18+, Python 3.9+, a Firebase project (login and Firestore), an LLM server, and API keys for Exa and OpenAlex (paper search).

### 1. Frontend

```bash
npm install && cp .env.example .env.local && npm run dev
```

Fill in `.env.local` with your Firebase web app settings. The app opens at `http://localhost:5173` and talks to the backend at `VITE_API_BASE_URL` (default `http://localhost:5001`).

### 2. Backend

```bash
cd backend && python3 -m venv venv && source venv/bin/activate && pip install -r requirements.txt
```

Put your Firebase service account file at `backend/firebase-service-account.json`, then create `backend/.env`:

```
# Paper search and login
EXA_API_KEY=...
OpenAlex_Key=...
GOOGLE_APPLICATION_CREDENTIALS=firebase-service-account.json
FIREBASE_AUTH_ENABLED=true            # false skips login checks for local testing

# LLM server, option A: any OpenAI-compatible server
# (OpenAI, a lab gateway, LiteLLM, vLLM, Ollama, LM Studio)
LLM_PROVIDER=openai
LLM_BASE_URL=https://your-llm-server/v1   # Ollama: http://localhost:11434/v1
LLM_API_KEY=...                           # can be empty for local servers
LLM_MODEL=your-model-name

# LLM server, option B: Amazon Bedrock (the default if LLM_PROVIDER is not set)
# LLM_PROVIDER=bedrock
# LLM_MODEL=us.anthropic.claude-sonnet-4-6
# AWS_DEFAULT_REGION=us-east-2
# AWS_ACCESS_KEY_ID=...
# AWS_SECRET_ACCESS_KEY=...

# Optional
# LLM_MAX_TOKENS=8192
# LLM_TEMPERATURE=0.7                     # leave out to use the model's default
```

Start the server with `python app.py`; it runs at `http://localhost:5001` (check `/api/health`). Use a strong model that can call tools, since the chat agent searches for papers on its own. Restart the server after editing `.env`.

### 3. Deploy (optional)

`scripts/rebuild.sh` deploys the backend to Google Cloud Run, then the frontend to Firebase Hosting. It needs the `gcloud` and `firebase` command-line tools, logged in.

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
