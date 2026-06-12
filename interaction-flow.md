# Interaction Flow: IdeaTracker Scaffolding Experience

---

## Overview

The experience follows a three-phase flow: **Annotate → Configure → Execute**. The user begins with a rough written idea, marks up specific parts of it, configures how each scaffolding function should behave, arranges the execution order in the pipeline bar, and then runs the agent. Output builds incrementally in the editor as each step completes.

## What features to remove for the new interaction

Remove the associate and think-out-side box function;
Change the trajectory panel sidebar into the step configuration sidebar, details see below

---

## Phase 1: Annotation

**Starting state:** The user has a rough idea written in the editor — a few sentences or a short paragraph. No annotations exist yet.

**Step 1 — Select text**
The user clicks and drags to highlight a word, phrase, or block of sentences in the editor. On release, a small floating action menu appears above the selection with five options:

> Distill · Elevate · Reframe · Elaborate · Critique

**Step 2 — Assign a scaffolding function**
The user clicks one of the five functions. The highlighted text is immediately marked with a colored underline corresponding to that function (each function has a distinct color). The sidebar opens automatically to the configuration panel for that function.

**Step 3 — Configure the function in the sidebar (keep using the existing configuration setting)**

Each function has its own configuration panel:

- **Distill** — In the sidebar, user can muli-select a list of candidate sub-concepts (e.g., highlight "responsibility" → suggests: moral accountability, legal liability, role obligations, delegated authority). The user selects which sub-concepts to distill into, and can add custom ones.

- **Elevate** — In the sidebar, the user selects one or more directions to elevate toward.

- **Reframe** — The sidebar shows the full idea and a set of pivot lens chips. The user picks a lens and optionally writes a short description of the pivot direction.

- **Elaborate** — The sidebar shows the highlighted portion (e.g., problem statement, method). There are two inputs: a free-text field where the user articulates what details to expand, and an optional reference attachment where they can pin one or more papers or articles to inform the elaboration.

- **Critique** — The sidebar shows different criterion, enabling users to customize.

**Step 4 — Repeat for other parts of the idea**
The user continues annotating other parts of the text. Each annotation is visually distinct by color. Multiple annotations of the same function type are allowed. Annotations cannot overlap.

At any point the user can click an existing annotation to reopen its sidebar configuration and adjust settings.

---

## Phase 2: Pipeline Configuration

**Step 5 — Review the auto-populated pipeline bar**
The user can review the pipeline in the sidebar (change the existing trajectory panel). It auto-populates with one step per function type used, ordered by a sensible default sequence:

> Distill → Elevate → Reframe → Elaborate → Critique

Functions not used in annotations are absent. If the user annotated multiple instances of the same function (e.g., two Elaborates on different parts of the text), they appear as a single step in the pipeline — the agent will process all instances of that type together in that step.

**Step 6 — Reorder steps (optional)**
The user drags steps in the pipeline bar to change the execution order. A tooltip on each step shows which annotation(s) it corresponds to, so the user can see the mapping. User can also delete that step.

**Step 7 — Insert breakpoints (optional)**
Between any two steps in the pipeline bar, the user can click a `+` divider to insert a breakpoint marker. A breakpoint pauses execution after that step, surfaces the intermediate output in the editor for review, and waits for the user to continue. Breakpoints are visually distinct (a pause icon between steps). The user can remove a breakpoint by clicking it.

**Step 8 — Review and run**
The pipeline bar shows the full configured sequence at a glance — steps, order, and any breakpoints. The user clicks **Run** to begin execution.

---

## Phase 3: Execution and Output

**Step 9 — Agent executes step by step**
The agent works through the pipeline in the configured order. While a step is running, that step in the pipeline bar is highlighted with a progress indicator.

**Step 10 — Output builds in the editor**
As each step completes, its output is appended to the editor as a new labeled section below the original idea. Each section is visually differentiated:

```
─────────────────────────────────
Original Idea
─────────────────────────────────
[user's original text, unchanged]

─────────────────────────────────
Distill: responsibility
─────────────────────────────────
[agent output: sub-concepts unpacked...]

─────────────────────────────────
Elevate → Research Question
─────────────────────────────────
[agent output: elevated framing...]

─────────────────────────────────
Elaborate: problem statement
─────────────────────────────────
[agent output: expanded detail...]
```

Each section is independently editable. The user can collapse sections they don't need.

**Step 11 — Breakpoint pause**
When the agent reaches a breakpoint, execution pauses. The pipeline bar shows a **Continue** button on the paused step. The editor surfaces the intermediate output so far. The user can:
- Read and edit any output section
- Adjust sidebar configurations for upcoming steps
- Click **Continue** to resume execution from the next step

This allows the user to course-correct mid-run — e.g., edit the Distill output before it influences how Elaborate behaves.

**Step 12 — Completion**
When all steps finish, the pipeline bar shows a completion state. The editor contains the full layered output: original idea at top, followed by one section per executed step. The user can freely edit any section, collapse steps, or copy the output for use elsewhere.

---

## Key Design Principles

**Annotation is the entry point for intent.** All configuration is tied to a specific piece of text — there is no abstract settings menu divorced from the idea itself.

**Pipeline bar is a live map, not a form.** It reflects what the user has annotated, updates automatically, and only requires interaction when the user wants to change the default order or add breakpoints.

**Execution is transparent.** The agent's progress is visible in both the pipeline bar (step-level) and the editor (output sections build as steps complete). The user always knows where in the pipeline the agent is.

**Breakpoints preserve control without imposing it.** The default run is fully automated. Breakpoints are opt-in for users who want to steer mid-execution. Most users can simply annotate → run.

**Output is layered, not replaced.** The original idea is never overwritten. Each scaffolding step adds a new section, making the transformation process legible and reversible.
