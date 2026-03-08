# IdeaTracker Implementation Plan

## Goal Description
Build IdeaTracker, a canvas-based ideation tool powered by React and React Flow, where users can brainstorm research ideas, apply AI-powered scaffolding functions, and track the history of their ideation process. The tool emphasizes a "productive friction" mode with structured pop-ups and follow-up AI dialogues to encourage active user reflection before generating AI outputs.

## User Review Required
> [!IMPORTANT]  
> The plan now details the **Backend Architecture** using Python, Flask, and LangChain, specifically tailored for the "Productive Friction" UX described in the design spec.
> 
> **LLM Choice & Academic Search**: As requested, we will use the **Google Gemini API** (via `langchain-google-genai`). For strictly *academic* database searches, the agent will be equipped with a layered set of academic tools: **ArxivQueryRun** for CS/AI/ML papers, **Semantic Scholar API** for broader coverage including HCI/CSCW/CHI venues, and **Crossref API** for DOI resolution and metadata fallback. When a user explicitly provides a DOI or ArXiv ID (e.g., in the Elaborate flow), the backend bypasses the agent's tool-selection step and calls the retrieval tool directly.
> 
> Please review the updated **Backend Architecture** section below, which clarifies the streaming strategy, session state design, Reframe's stateless multi-step flow, and the restructured endpoint layout.

## Proposed Changes

### Setup and Infrastructure
- Initialize Vite project with React and TypeScript.
- Set up a robust CSS design system ([index.css](file:///Users/home/Documents/IdeaTracker/src/index.css)) emphasizing elegant, high-quality UI elements, glassmorphism modals, and smooth animations.
- Install dependencies: `reactflow` for the canvas, `lucide-react` for icons, and a state manager (e.g., `zustand`).

### User Interface & Canvas (React Flow)
- **Canvas Wrapper**: Utilize React Flow to provide a panning and zooming infinite canvas.
- **Node Creation & Editing**: Users double-click the canvas to create a new idea node and start typing. 
- **Free-Form Text Nodes (Tiptap)**: Instead of rigid UI components with explicit title/description inputs and save buttons, nodes will act as seamless, auto-expanding text blocks powered by Tiptap.
  - Visually, typing feels like interacting with a blank whiteboard or free-text document. No visible borders or backgrounds when not selected.
  - **Implicit Structure**: To maintain compatibility with the AI Scaffolding tools (which require a Title and Description), the **first line** (Heading 1 or first block) of the text block is treated as the Title, and all **subsequent lines** are the Description.
  - **Continuous Editing**: No explicit "Edit Mode" or "Save" buttons. Changes are saved automatically as you type to Zustand.
  - Each node still has a clickable "dot" for minimizing/expanding iterations.
- **Toolbars**:
  - **Text-level Toolbar**: Triggered when a user highlights text within an idea node's title or description (Distill, Elevate, Revise).
  - **Whole-node Toolbar**: Triggered when a user clicks the entire idea node (Reframe, Elaborate, Critique, Associate, Think outside the box).
  > Note: *Critique, Associate, and Think outside the box* tools will read the node's Description and are only available if the node is a "concrete draft" (i.e., the Description part is filled out).

### Scaffolding Modals & "Productive Friction" Flows
- **Direct Mode**: Single click for immediate AI response.
- **Friction Mode UI**: We will build two distinct custom UI components using our existing glassmorphism CSS system:
  1. **Simple Popup Modal**: For quick, single-turn interactions.
  2. **AI Dialogue Interface**: A broader, chat-like modal representing an expanded conversation. Responses will stream token-by-token via SSE so users see output immediately rather than waiting for the full response.
- **Adaptive Sizing**: Modals will adjust height based on content, with a 70vh max-height and internal scrolling.
- **Modal Style Gallery**:
  - We will implement four distinct CSS styles for these modals:
    - **Floating Glassmorphism**: Translucent, high-blur, futuristic.
    - **Architectural Monochrome**: Sharp, 1px lines, professional/blueprint feel.
    - **Soft Elevation**: Highly rounded, soft shadows, airy and approachable.
    - **Minimalist Side Panel**: Slides in from the right, efficient for multitasking.
  - A **Modal Style Selector** will be added to the UI (likely as a toggle or floating button) to allow the user to switch styles instantly.

### Component Updates
- **[MODIFY] [useUiStore.ts](file:///Users/home/Documents/IdeaTracker/src/store/useUiStore.ts)**: Add `modalStyle` state and `setModalStyle` action.
- **[MODIFY] [index.css](file:///Users/home/Documents/IdeaTracker/src/index.css)**: Implement the four modal themes using CSS classes.
- **[MODIFY] [Modals.tsx](file:///Users/home/Documents/IdeaTracker/src/components/Modals.tsx)**: Dynamic class application based on selected style; handle SSE streaming responses from `/api/dialogue/message`.
- **[NEW] [ModalGallery.tsx](file:///Users/home/Documents/IdeaTracker/src/components/ModalGallery.tsx)**: UI component for selecting the modal style.
- **[MODIFY] [App.tsx](file:///Users/home/Documents/IdeaTracker/src/App.tsx)**: Integrate the `ModalGallery`.

### History Tracking
- **Floated Tracker**: A top-right overlay displaying a summary of AI and manual operations.
- **Timeline Display**: Clicking the tracker opens the full operation timeline.
- **Canvas Allocation**: Clicking a specific operation in the timeline smoothly pans/zooms the React Flow canvas to the associated idea node.

---

## Backend Architecture (Flask + LangChain)

### Setup and Infrastructure
- **Framework**: Python `Flask` for handling REST API requests from the frontend. `flask-cors` to allow cross-origin requests from the Vite dev server.
- **LangChain Core**: Use `langchain`, `langchain-core`, and Google's specific provider SDK (`langchain-google-genai`).
- **Academic Tools — Layered Strategy**: The agent will be equipped with three complementary tools to cover the full range of academic sources relevant to this research tool:
  - **ArxivQueryRun**: CS, AI, and ML papers.
  - **Semantic Scholar API** (via `requests`): Broader coverage including HCI, CSCW, and CHI venues not well-indexed on ArXiv.
  - **Crossref API**: DOI resolution, metadata fallback, and citation lookups.
  - When a user explicitly provides a DOI or ArXiv ID (in Elaborate or dialogue operations), the backend skips agent tool-selection entirely and calls the retrieval tool directly. This avoids unnecessary LLM token usage when the source is already known.
- **Streaming**: All LLM responses use LangChain's `.astream()` with Flask's `stream_with_context` to deliver token-by-token output via **Server-Sent Events (SSE)**. This prevents the UI from showing a blank modal during long agent reasoning chains (which can take 15–30 seconds).
- **Timeouts & Graceful Degradation**: All LangChain calls are wrapped with a 30-second timeout. If an academic search tool fails, the agent falls back to LLM-only generation and includes a `"tool_fallback": true` flag in the response so the UI can surface a subtle notice.

### Session State Management

Dialogue operations (Associate, Think Outside the Box) require persistent chat history scoped to individual nodes. History is stored in-memory on the server, keyed by `sessionId` (a `nodeId`-derived identifier passed by the frontend):

```python
from langchain_community.chat_message_histories import ChatMessageHistory

session_store: dict[str, ChatMessageHistory] = {}

def get_session_history(session_id: str) -> ChatMessageHistory:
    if session_id not in session_store:
        session_store[session_id] = ChatMessageHistory()
    return session_store[session_id]
```

This ensures concurrent dialogue sessions on different nodes do not bleed into each other. For the current single-user prototype, in-memory storage is sufficient; a Redis backend can be swapped in later if multi-user support is needed.

### Endpoint Structure

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/text-operation` | POST | Distill, Elevate, Revise (stateless) |
| `/api/idea-operation` | POST | Elaborate, Critique (stateless) |
| `/api/reframe/directions` | POST | Reframe Step 1: generate repositioning directions |
| `/api/reframe/finalize` | POST | Reframe Step 3: generate final revised idea from user selection |
| `/api/dialogue/message` | POST (SSE stream) | Associate / Think Outside the Box — single turn |
| `/api/dialogue/synthesize` | POST | Convert full chat history into final node content |

### AI Scaffold Operations Implementation

The backend exposes endpoints for the two interaction modes defined in the design spec: **Direct Mode** (one-shot generation) and **Friction Mode** (multi-step dialogue).

#### 1. Text-Level Operations (Distill, Elevate, Revise)
- **Endpoint**: `/api/text-operation`
- **Design**: Stateless. The frontend sends selected text plus any user reflection answers; the backend returns only the replacement text for the highlighted portion. The frontend replaces only that span without touching the rest of the node.
- **LangChain Flow**:
  - **Distill**: Prompt the LLM to extract underlying concepts and sub-dimensions from the selected text.
  - **Elevate**: Prompt the LLM to abstract the selected text into higher-level overarching themes.
  - **Revise**: Prompt the LLM to edit the text based on standard revision practices and the user's stated revision goal.
- **Friction Integration**: In Friction Mode, the frontend first prompts the user with a reflection question (Q1). The backend receives both the selected text and the user's reflection answers to generate the final AI output.

#### 2. Idea-Level Operations (Elaborate, Critique)
- **Endpoint**: `/api/idea-operation`
- **LangChain Flow**:
  - **Elaborate**: 
    - *UI Step*: The frontend allows the user to type a motivation and search for related academic work. Search results (titles/abstracts) are displayed; the user selects specific articles.
    - *Backend Execution*: Receives the idea, the user's motivation, and the identifiers (DOIs or ArXiv IDs) of selected articles. Because identifiers are explicit, the backend calls retrieval tools directly (no agent tool-selection step) to fetch abstracts, then elaborates the idea against that literature.
  - **Critique**: Receives the idea and the user's step-by-step criteria definitions. The LLM evaluates the idea strictly against those user-provided definitions — no inferred criteria.

#### 3. Reframe (Multi-Step, Stateless)
- **Endpoints**: `/api/reframe/directions` and `/api/reframe/finalize`
- **Design**: Reframe's three-step flow (generate → select → finalize) is handled statelessly. The frontend holds the intermediate state (the generated directions) and re-sends it to the backend in Step 3 alongside the user's selection. This avoids server-side session management for what is effectively a two-request exchange.
- **LangChain Flow**:
  - *Step 1*: Backend receives the current node idea, the user's current domain, and suggested new domains. The LLM generates several structured repositioning directions.
  - *Step 2*: The UI presents these directions. The user selects or edits one. (Frontend only — no backend call.)
  - *Step 3*: Backend receives the original idea **plus** the user's chosen direction (re-sent from frontend state) and generates the final revised idea, which the frontend appends as a new connected node.

#### 4. Continuous Dialogue Operations (Associate, Think Outside the Box)
- **Endpoint**: `/api/dialogue/message` (SSE stream), `/api/dialogue/synthesize`
- **Design**: Each request to `/api/dialogue/message` includes the `sessionId` and the user's message. The backend retrieves the stored `ChatMessageHistory` for that session, appends the new message, runs the agent, and streams the response back via SSE. The full history is thus maintained across turns without the frontend managing it.
  - **Direct Article Specification**: The UI allows users to type a specific article name, DOI, or URL. If an identifier is provided, the backend fetches that article directly rather than running a broader search.
  - **Associate**: The LLM acts as an interviewer, asking follow-up questions about mechanisms from other fields (or from the user-provided article) before synthesizing a cross-domain connection.
  - **Think Outside the Box**: The LLM challenges the user's stated assumptions based on general knowledge or a user-specified article.
- **Final Synthesis** (`/api/dialogue/synthesize`): When the user clicks "Stop chatting and start exploring", the frontend sends the `sessionId`. The backend retrieves the full chat history, passes it through a separate constrained prompt (not the dialogue model), and returns a **structured response** with `title` and `description` fields separately — making it straightforward for the frontend to diff against the original node content and display what changed.

### Frontend/Backend Data Exchange

**Request payload** (all endpoints):
```json
{
  "nodeId": "node-42",
  "operationType": "elaborate",
  "content": { "title": "...", "description": "..." },
  "userReflections": { "motivation": "...", "articleIds": ["10.1145/...", "2301.00001"] },
  "sessionId": "node-42"
}
```

**Response format** (non-streaming endpoints):
```json
{
  "output": {
    "title": "Revised idea title",
    "description": "Revised idea body..."
  },
  "intermediate_steps": [
    { "action": "SemanticScholarSearch", "observation": "Found 3 relevant papers on X..." }
  ],
  "tool_fallback": false
}
```

**SSE stream format** (`/api/dialogue/message`):
```
data: {"token": "Here"}
data: {"token": " is"}
data: {"token": " my"}
data: {"done": true, "intermediate_steps": [...]}
```

- **UI Integration**: Update [Modals.tsx]to handle SSE streams for dialogue and standard `fetch` for all other endpoints, replacing the hardcoded `setTimeout` mocks.

---

## Verification Plan

### Automated Tests
- Run `npm run lint` and `npm run build` to ensure project integrity.
- Write unit tests for core state updates (especially history appending and node connecting logic).
- Write backend unit tests for session isolation: verify that two concurrent `sessionId` values produce independent `ChatMessageHistory` instances.

### Manual Verification
- **Canvas Interaction**: Test double-clicking to create nodes, expanding/collapsing node chains, and canvas panning/zooming.
- **Toolbar Triggers**: Verify selection of text triggers the text-level toolbar, and node-selection triggers the whole-node toolbar.
- **Scaffolding Flows**:
  - Walk through Friction Mode for Distill (in-place text update).
  - Walk through Reframe's full three-step flow: verify frontend re-sends generated directions in Step 3 and no server session is required.
  - Walk through Associate (streaming chat interface → synthesis → new connected node); verify SSE tokens appear progressively.
- **Academic Search Coverage**: Test Elaborate with an HCI paper DOI (Semantic Scholar path) and an AI paper (ArXiv path) to verify the layered tool strategy.
- **Fallback Behavior**: Simulate a Semantic Scholar API failure and verify the UI surfaces the fallback notice while still producing output.
- **History Tracker**: Perform operations, open the top-right timeline, click an item, and verify the canvas auto-centers on the correct node.