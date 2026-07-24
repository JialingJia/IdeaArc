export interface RefEntry {
    paperId: string;
    authors: string[];
    year: number | null;
    title: string;
    venue: string;
    url?: string;
}

export interface GraphDelta {
    addedPapers: number;
    addedConcepts: number;
    addedEdges: number;
}

export type EditorTab = {
    id: string;
    title: string;
    content: string;
    historyCursor: string | null;
    colorIndex: number;
    references?: RefEntry[];
    isTutorial?: boolean;
}

export type TrajectoryNode = {
    id: string;
    timestamp: number;
    scaffoldType: string;
    level: 'text' | 'idea';
    stateBefore: string;
    stateAfter: string;
    diffData?: any;
    parentId: string | null;
    tabId: string;
    version: string;
}

// ---------------------------------------------------------------------------
// Annotation + Pipeline types (new interaction model)
// ---------------------------------------------------------------------------
// The seven scaffolding functions, organized by the two thinking patterns they
// support (Guilford's divergent vs. convergent production). Divergent scaffolds
// expand the idea space; convergent scaffolds narrow it. See src/skills.ts for
// the full registry (labels, colors, grouping, theory roots, backend ops).
export type FunctionType =
    // divergent
    | 'frame' | 'associate' | 'thinkOutsideBox' | 'elaborate'
    // convergent
    | 'decompose' | 'critique' | 'synthesize';

// Concise, usage-guiding descriptions for each scaffolding function.
// Shown as tooltips in the annotation menu and as guidance in the Configure panel.
export const FUNCTION_DESCRIPTIONS: Record<FunctionType, string> = {
    frame: 'Turn a vague observation into a sharp problem statement.',
    associate: 'Connect the idea to remote, cross-disciplinary concepts and analogies.',
    thinkOutsideBox: 'Break the idea’s core assumptions with a bold, unconventional reframe.',
    elaborate: 'Expand a part with concrete detail, grounded in references you attach.',
    decompose: 'Break a broad concept into sharper, more specific sub-concepts.',
    critique: 'Evaluate the idea against your criteria and gaps in the literature.',
    synthesize: 'Combine several annotated parts into one unified, stronger idea.',
};

// How a scaffold's output relates to the highlighted text:
//  - 'replace':  output is a better VERSION of the text → it takes the text's
//                place and the original collapses beneath the title (reference).
//  - 'additive': output is a DERIVATIVE (concepts, questions, critique, a
//                synthesized idea) → the original stays visible and the output
//                attaches below it as a collapsible block.
export const SCAFFOLD_MODE: Record<FunctionType, 'replace' | 'additive'> = {
    frame: 'replace',
    associate: 'additive',
    thinkOutsideBox: 'additive',
    elaborate: 'additive',
    decompose: 'additive',
    critique: 'additive',
    synthesize: 'additive',
};

/** One source picked on the working surface for Synthesize — a chat message or a
    document passage. `text` is the content to combine; `id` keys selection/removal. */
export interface SynthSource { id: string; text: string; label?: string; functionType?: FunctionType }

/** Provenance of a free-text steer inside a scaffold config: did the participant
    adopt an AI-generated option as-is, adopt one and then edit it, write their own
    direction, or leave it blank (letting the model choose)? Recorded on the config
    so the study log can separate adoption of AI direction from manual steering —
    both otherwise land in the same field. */
export type SteerSource = 'suggested' | 'edited_suggestion' | 'manual' | 'none';

/** One literature search the participant ran inside Elaborate. Every executed
    query is kept — including the ones that returned nothing or whose results were
    all discarded — so the log shows how the participant hunted, not just what
    they ended up keeping. */
export interface PaperSearchRecord {
    query: string;
    sortBy: 'relevance' | 'citations';
    /** Results on the first page of this query; 0 = the query found nothing. */
    resultCount: number;
    at: string;
}

export type AnnotationConfig =
    // divergent
    // `selectedFraming` / `adoptedSeed` hold the AI option the participant picked,
    // kept even after they edit the steer: the generated option lists aren't
    // persisted, so without it the log can't say what was adopted or how far the
    // participant moved away from it.
    | { type: 'frame'; selectedIndex: number; selectedFraming?: string; framingSource?: SteerSource; refinement: string; focus?: string }
    | { type: 'associate'; seed: string; seedSource?: SteerSource; adoptedSeed?: string }
    | { type: 'thinkOutsideBox'; seed: string; seedSource?: SteerSource; adoptedSeed?: string }
    // `searchQueries`/`paperQueries` record how the literature was steered: the
    // queries are the participant's own words (otherwise lost — only the papers
    // they kept survive in the config), and each kept paper is attributed to the
    // query that surfaced it. An empty `paperIds` means the search was delegated
    // to the model entirely.
    | { type: 'elaborate'; motivation: string; paperIds: string[]; paperObjects: any[]; searchQueries?: PaperSearchRecord[]; paperQueries?: Record<string, string> }
    // convergent
    // `manualConcepts`/`manualDomains` record the concepts and domains the
    // participant typed or renamed themselves; everything else in the breakdown
    // was AI-generated, so intersecting them with `selectedConcepts` separates
    // adopted concepts from self-authored ones.
    | { type: 'decompose'; selectedConcepts: string[]; appendExplanations: boolean; focus?: string; extractedConcepts?: string[]; activeConcept?: string; manualConcepts?: string[]; manualDomains?: string[] }
    | { type: 'critique'; mode: 'direct' | 'freeform'; selectedSets: string[]; freeformPrompt: string }
    | { type: 'synthesize'; selectedAnnotationIds: string[]; direction: string; sourceItems?: SynthSource[] }

/** Standard idea-quality evaluation frameworks for the critique "Direct" mode.
    Each set maps to an established framework; its metrics carry the descriptions
    the LLM grounds its critique on. Shared by the config UI and the runner. */
export interface CritiqueMetric { name: string; description: string }
export interface CritiqueFramework { id: string; name: string; metrics: CritiqueMetric[] }

export const CRITIQUE_FRAMEWORKS: CritiqueFramework[] = [
    {
        id: 'creativity',
        name: 'Creativity (Novelty × Value)',
        metrics: [
            { name: 'Novelty', description: 'The idea is new and original — distinct from existing work, not an incremental restatement of what already exists.' },
            { name: 'Value', description: 'The idea is useful and offers meaningful value to its intended domain or audience.' },
        ],
    },
    {
        id: 'research',
        name: 'Idea Quality',
        metrics: [
            { name: 'Novelty', description: 'The idea presents a new and original contribution to the field.' },
            { name: 'Relevance', description: "The idea addresses the identified problem or gap in the research field." },
            { name: 'Feasibility', description: 'The idea can be completed with available resources and within a reasonable timeframe.' },
            { name: 'Specificity', description: "The idea is described in sufficient detail to support implementation." },
        ],
    },
    {
        id: 'heilmeier',
        name: 'Heilmeier Catechism',
        metrics: [
            { name: 'Objective', description: 'What is the idea trying to do, articulated plainly with no jargon?' },
            { name: 'Current Practice & Limits', description: 'How is this done today, and what are the limitations of current practice?' },
            { name: "What's New & Why It'll Succeed", description: 'What is new in this approach, and why does it have a credible chance of succeeding?' },
            { name: 'Who Cares / Impact', description: 'Who cares? If it succeeds, what difference does it make and to whom?' },
            { name: 'Risks', description: 'What are the main risks and how might they be mitigated?' },
            { name: 'Cost & Duration', description: 'What would it cost and how long would it take to carry out?' },
            { name: 'Success Metrics', description: 'What are the mid-term and final checks that would demonstrate success?' },
        ],
    },
];

/** Expand selected framework set ids into a deduped list of metric criteria
    (first occurrence of a metric name wins). */
export function metricsForSets(setIds: string[]): CritiqueMetric[] {
    const seen = new Set<string>();
    const result: CritiqueMetric[] = [];
    for (const id of setIds) {
        const fw = CRITIQUE_FRAMEWORKS.find(f => f.id === id);
        if (!fw) continue;
        for (const m of fw.metrics) {
            const key = m.name.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            result.push(m);
        }
    }
    return result;
}

export interface Annotation {
    id: string;
    tabId: string;
    functionType: FunctionType;
    selectedText: string;
    loadingState: 'idle' | 'loading' | 'ready' | 'error';
    options: any;
    /** Generated plain-text result, populated after the scaffold runs. Read by
        synthesize to combine the outputs of prior scaffolds. */
    output?: string;
    refsStructured?: RefEntry[];
    theoreticalFrameworks?: Record<string, string[]>;
    config: AnnotationConfig;
}

export interface Suggestion {
    id: string;
    tabId: string;
    selectedText: string;
    functionType: FunctionType;
    rationale: string;
    expectedOutcome: string;
    /** Rank assigned by the model; 1 = highest-value "start here" move. */
    priority: number;
    /** Pre-configuration the model derived from its rationale (function-specific
        keys, e.g. motivation/refinement/direction/inferenceTypes/criteria). */
    config: Record<string, any>;
}

export type PipelineRunState = 'idle' | 'running' | 'paused' | 'done' | 'error';
export type StepProgress = 'pending' | 'running' | 'done' | 'error';

export interface EditorState {
    activeTabId: string | null;
    tabs: EditorTab[];
    trajectoryNodes: Record<string, TrajectoryNode>;
    showOnlyCurrentTrajectory: boolean;
    nextMajorVersion: number;
    addTab: (tab: Omit<EditorTab, 'colorIndex'>) => void;
    closeTab: (id: string) => void;
    setActiveTab: (id: string) => void;
    updateTabContent: (id: string, content: string, title?: string) => void;
    updateTabReferences: (id: string, references: RefEntry[]) => void;
    setTabHistoryCursor: (tabId: string, cursorId: string | null) => void;
    addTrajectoryEvent: (event: Omit<TrajectoryNode, 'version'>) => void;
    restoreAsNewVersion: (tabId: string, trajectoryId: string) => void;
    updateTrajectoryEventLabel: (id: string, label: string) => void;
    updateTrajectoryEventContent: (id: string, stateAfter: string) => void;
    setShowOnlyCurrentTrajectory: (show: boolean) => void;
    resetSession: () => void;
    openTutorialTab: () => void;
}
