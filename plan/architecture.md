# IdeaTracker Unified Architecture

*Knowledge-Grounded Scaffolding for Research Ideation*

---

## 1. Overview

IdeaTracker is a canvas-based research ideation tool where researchers place idea nodes on an infinite canvas and apply AI-powered operations to develop, challenge, reframe, and ground those ideas in academic literature.

### Core Idea
> Every operation is a different cognitive move, but all cognitive moves should be grounded in the same evolving body of literature. The Knowledge Graph is that shared ground.

### Architecture Goals
- Replace fragmented independent pipelines with a **unified agent core**
- Build a **per-canvas Knowledge Graph** that all operations contribute to
- Enable operations to learn from each other's outputs

---

## 2. The Eight Cognitive Moves

Each operation represents a distinct thinking strategy. They group into **four cognitive families**:

### 2.1 Decomposition (Distill & Elevate)

**Distill — Zoom In**
- **What it does:** Breaks a concept into sub-dimensional parts
- **User asks:** "What is actually inside this idea?"
- **Friction:** "What sub-dimensional concepts do you already see?"
- **Output:** 10 tag-style options → user selects one → text replaced in-place
- **Graph behavior:** Reads concept neighbors; writes selected concept

**Elevate — Zoom Out**
- **What it does:** Abstracts a concept to higher-level themes
- **User asks:** "What larger conversation does this idea belong to?"
- **Friction:** "What overarching concepts does this idea connect to?"
- **Output:** 3 theme options → user selects and edits → text replaced in-place
- **Graph behavior:** Traverses graph upward; writes selected theme

### 2.2 Repositioning (Reframe)

**Reframe — Translate Across Domains**
- **What it does:** Moves an idea from one research domain to another
- **User asks:** "If this idea lived somewhere else, what would it look like?"
- **Friction (2-part):**
  1. "What domain does this idea currently align with?"
  2. "What other domains could it relate to?"
- **Output:** 
  - Stage 1: 3 directional options
  - Stage 2: Full {title, description} rewrite → new child node
- **Graph behavior:** Reads cross-domain bridging papers; writes new papers + child node

### 2.3 Enrichment (Elaborate)

**Elaborate — Ground in Literature**
- **What it does:** Enriches idea by synthesizing with academic papers
- **User asks:** "What has been done, and how does my idea build on it?"
- **Friction (2-part):**
  1. "What prior work does this idea build on?" (with ArXiv search)
  2. "Briefly describe your motivation and why this idea stands out"
- **Output:** New child node with inline citations + References section
- **Graph behavior:** PRIMARY write path; ingests papers + concepts; incremental across sessions

### 2.4 Evaluation (Critique)

**Critique — Stress-Test Against Criteria**
- **What it does:** Evaluates idea against user-defined standards
- **User asks:** "Does this hold up against what matters in my field?"
- **Friction (2-stage):**
  1. Name the criteria (e.g., "Novelty", "Feasibility")
  2. Describe what each criterion means
- **Output:** Structured critique card → yellow-highlighted child node (refreshable)
- **Graph behavior:** Reads counter-evidence; writes critique node

### 2.5 Direct Revision (Revise)

**Revise — Improve the Writing**
- **What it does:** Refines selected text based on academic standards
- **User asks:** "How do I say this better?"
- **Friction:** Optional free-text field for specific focus
- **Output:** Single revised string → editable → text replaced in-place
- **Graph behavior:** Read-only consistency check; writes nothing

### 2.6 Dialogue-Based Synthesis (Associate & Think Outside the Box)

**Associate — Build Bridges to Other Domains**
- **What it does:** Explores structural analogies with other fields
- **User asks:** "What elsewhere looks like this, and what can I borrow?"
- **Friction:** "Specify potential similar concepts from other fields"
- **Output:** Streamed dialogue → synthesis → new child node
- **Graph behavior:** Live read/write; grows graph during conversation

**Think Outside the Box — Challenge Assumptions**
- **What it does:** Identifies and challenges foundational assumptions
- **User asks:** "What if this idea's core premises were false?"
- **Friction:** "What fundamental principles or rules does this idea embody?"
- **Output:** Streamed dialogue → synthesis → new child node
- **Graph behavior:** Live read/write; surfaces contradicting papers

---

## 3. The Knowledge Graph

### 3.1 Why a Graph?

Without shared knowledge, each operation is epistemically isolated. The graph makes relationships visible: when "self-determination" appears in both elder-care and education papers, cross-domain Reframe becomes possible.

### 3.2 Schema

**Node Types:**
- `IdeaNode` — The researcher's idea (id, title, description, canvas_id)
- `Paper` — Academic paper (arxiv_id, title, abstract, authors, year, venue)
- `Concept` — Extracted term or theme (label)

**Edge Types:**
- `IdeaNode -[cites]→ Paper` — User selected this paper in Elaborate
- `IdeaNode -[has_concept]→ Concept` — User selected this concept in Distill/Elevate
- `IdeaNode -[spawned_from]→ IdeaNode` — Parent-child on canvas
- `Paper -[contains_concept]→ Concept` — Extracted during ingestion
- `Paper -[cited_by]→ IdeaNode` — Inverse of cites

### 3.3 How the Graph Is Built

| Mechanism | Description |
|-----------|-------------|
| **Explicit user action** | Selected papers/concepts create nodes and edges |
| **Agent-triggered retrieval** | Operations call `search_arxiv` and auto-ingest results |
| **Concept extraction** | Every ingested paper gets automatic concept extraction |

---

## 4. Unified Agent Architecture

### 4.1 The Problem

Current system: 8 endpoints, 8 prompts, 8 state managers. Operations can't share context.

### 4.2 The Solution

**Single agent endpoint** with:
- Shared Tool Registry
- Knowledge Graph Query Layer
- Configurable personas (not separate code paths)

### 4.3 Request Flow

```
User triggers operation
  ↓
POST /api/agent
  { operation, nodeContent, selectedText, userInput, sessionId, context }
  ↓
OperationConfig lookup (pattern, persona, outputSpec)
  ↓
GraphQueryLayer (retrieve relevant subgraph)
  ↓
Agent (ReAct loop with Tool Registry)
  ↓
OutputRouter (text | node | options | stream)
  ↓
GraphWriter (persist new nodes/edges)
  ↓
{ outputType, payload, graphDelta, context }
```

### 4.4 Operation Configuration

Each operation = one config object:

```javascript
{
  operation: 'distill',
  pattern: 'seed-select',
  frictionPrompt: "What sub-dimensional concepts do you already see?",
  agentPersona: "Extract sub-dimensions from literature...",
  outputSpec: 'string[]',
  outputCount: 10,
  outputTarget: 'text-replace',
  tools: ['query_graph', 'generate_options'],
  graphReads: ['concept_neighbours'],
  graphWrites: ['concept']
}
```

### 4.5 Tool Registry

All operations share these tools:

| Tool | Description | Used By |
|------|-------------|---------|
| `search_arxiv(query, offset)` | Search ArXiv, auto-ingest results | Elaborate, Reframe, Associate, TOTB |
| `fetch_abstract(id)` | Retrieve single paper abstract | Elaborate |
| `query_graph(nodeId, relation, depth)` | Traverse Knowledge Graph | All operations |
| `generate_options(prompt, n)` | Generate N candidates | Distill, Elevate, Reframe |
| `rewrite_node(idea, direction, context)` | Full {title, description} rewrite | Reframe, Elaborate, Associate, TOTB |
| `critique_node(idea, criteria, context)` | Structured critique output | Critique |
| `revise_text(text, goal, context)` | Single improved string | Revise |
| `ask_clarifying_question(history, graph)` | Generate Socratic question | Associate, TOTB |
| `ingest_paper(paper)` | Write Paper + Concept nodes | Called after search/fetch |

---

## 5. Interaction Patterns

### Pattern A: Seed → Generate Options → Select
**Operations:** Distill, Elevate, Reframe

1. User provides seed (friction question)
2. Agent queries graph → generates options
3. User selects and optionally edits
4. Apply content (text-replace or new node)
5. Graph writer records selection

### Pattern B: Curate → Enrich
**Operations:** Elaborate

1. Friction questions + integrated ArXiv search
2. User selects papers
3. Papers + concepts written to graph
4. Agent rewrites with full graph context
5. New child node with citations

### Pattern C: Reflect → Execute
**Operations:** Critique, Revise

1. Friction UI collects structured input
2. Agent queries graph for context
3. Single-shot LLM call
4. Output applied directly

### Pattern D: Seed → Dialogue → Synthesize
**Operations:** Associate, Think Outside the Box

1. Friction question seeds dialogue
2. Multi-turn conversation with live graph access
3. Agent may call `search_arxiv` mid-dialogue
4. User concludes dialogue
5. Agent synthesizes with full history + graph
6. New child node created

---

## 6. Graph-Grounded Behavior

### How Each Operation Uses the Graph

| Operation | Reads From Graph | Writes To Graph |
|-----------|------------------|-----------------|
| **Distill** | Concept neighbors via cited papers | Selected concept |
| **Elevate** | Concepts across multiple papers | Selected theme |
| **Reframe** | Cross-domain bridging papers | Bridging papers + child node |
| **Elaborate** | Full subgraph from ancestors | Papers + concepts + child node |
| **Critique** | Counter-evidence papers | Critique child node |
| **Revise** | Concepts for consistency check | Nothing (read-only) |
| **Associate** | Live throughout dialogue | Papers per turn + child node |
| **Think OTB** | Contradicting papers | Papers + child node |

### Key Insight
Operations produce outputs **grounded in literature**, not LLM hallucinations. The graph ensures every suggestion is traceable to actual academic work.

---

## 7. Frontend Contract

### Unified Request
```javascript
POST /api/agent
{
  operation: 'distill',
  nodeContent: { title, description },
  selectedText: "patient autonomy",
  userInput: { ... },
  sessionId: "abc123",
  context: { ... }
}
```

### Unified Response
```javascript
{
  outputType: 'text' | 'node' | 'options' | 'stream',
  payload: <operation-specific>,
  graphDelta: {
    addedPapers: 3,
    addedConcepts: 5,
    addedEdges: 8
  },
  context: {
    abstractsContext?: "...",
    critiquePayload?: { ... }
  }
}
```

The `graphDelta` field enables live feedback: *"3 papers and 5 concepts added to your knowledge base"*

---

## 8. Extension Path

### Adding a New Operation

To add a new operation, you need:

1. **One config entry** in OperationConfig registry
2. **One new tool** (if genuinely new capability needed)
3. **One modal UI shape** (if pattern not already implemented)

### Compounding Value

Because the Knowledge Graph accumulates across all operations:
- New operations immediately benefit from full research context
- No cold starts from empty LLM calls
- **The more you use it, the smarter it gets**

---

## 9. Summary: Operations at a Glance

| Operation | Pattern | Cognitive Move | Key Distinction | Graph Role |
|-----------|---------|----------------|-----------------|------------|
| **Distill** | A | Zoom in | 10 tag options; text-level | Reads neighbors; writes concept |
| **Elevate** | A | Zoom out | 3 themes; text-level | Traverses upward; writes theme |
| **Reframe** | A | Translate | 2-part domain seed; bridging papers | Reads cross-domain; writes papers |
| **Elaborate** | B | Ground | User-curated; incremental | PRIMARY write path |
| **Critique** | C | Stress-test | 2-stage criteria; refreshable | Reads counter-evidence |
| **Revise** | C | Refine | Minimal friction; lightest op | Read-only |
| **Associate** | D | Bridge | Additive dialogue; live writes | Grows during conversation |
| **Think OTB** | D | Challenge | Subtractive dialogue; contradictions | Surfaces opposing papers |

---

*This unified architecture transforms IdeaTracker from a collection of isolated AI tools into a cumulative knowledge system that grows smarter with every interaction.*



## todo
- let users leave memo
- document uesr actions, including editing and revert...