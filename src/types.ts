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

export interface AgentResponse {
    outputType: 'options' | 'text' | 'node' | 'stream';
    payload: any;
    graphDelta: GraphDelta;
    context: Record<string, any>;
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
export type FunctionType =
    | 'distill' | 'elaborate' | 'critique'
    | 'frame' | 'synthesize' | 'infer';

// Concise, usage-guiding descriptions for each scaffolding function.
// Shown as tooltips in the annotation menu and as guidance in the Configure panel.
export const FUNCTION_DESCRIPTIONS: Record<FunctionType, string> = {
    frame: 'Turn a vague observation into a sharp problem statement.',
    distill: 'Unpack a broad concept into sharper, more specific sub-concepts.',
    elaborate: 'Expand a part with concrete detail, grounded in references you attach.',
    synthesize: 'Combine several annotated parts into one unified, stronger idea.',
    infer: 'Derive research questions, hypotheses, methods, or contributions from the idea.',
    critique: 'Stress-test the idea against your criteria and gaps in the literature.',
};

// How a scaffold's output relates to the highlighted text:
//  - 'replace':  output is a better VERSION of the text → it takes the text's
//                place and the original collapses beneath the title (reference).
//  - 'additive': output is a DERIVATIVE (concepts, questions, critique, a
//                synthesized idea) → the original stays visible and the output
//                attaches below it as a collapsible block.
export const SCAFFOLD_MODE: Record<FunctionType, 'replace' | 'additive'> = {
    frame: 'replace',
    elaborate: 'additive',
    distill: 'additive',
    infer: 'additive',
    synthesize: 'additive',
    critique: 'additive',
};

export type InferenceType = 'research_questions' | 'hypotheses' | 'methodology' | 'contributions';

/** A study component the Infer scaffold can generate. `id` is the key sent to the
    backend; presets use stable ids while user-defined ones carry a `custom-` id and
    their own label/description (the backend grounds generation on the description). */
export interface InferComponent { id: string; label: string; description: string; grounded: boolean }

export const INFER_PRESETS: InferComponent[] = [
    { id: 'study_proposal', label: 'Study Proposal', description: 'A full proposal: title, problem statement, related work, proposed solution, and evaluation plan', grounded: true },
    { id: 'research_questions', label: 'Research Questions', description: 'Empirically addressable questions that follow from the idea', grounded: true },
    { id: 'hypotheses', label: 'Hypotheses', description: 'Testable predictions with theoretical rationale', grounded: true },
    { id: 'methodology', label: 'Methodology', description: 'Appropriate research design and approach', grounded: false },
    { id: 'contributions', label: 'Contributions', description: 'Theoretical, empirical, and practical contributions', grounded: false },
];

/** Reusable prompt configs surfaced as one-click chips in the baseline chat.
    Each `prompt` is sent as the user message; the chat grounds it on the active
    editor content and can cite literature, so these mirror the Infer presets but
    on the free-form chat surface. Keep `study_proposal` aligned with the
    backend `study_proposal` inference_label so both surfaces produce the same shape. */
export interface ChatPromptConfig { id: string; label: string; description: string; prompt: string }

export const CHAT_PROMPT_CONFIGS: ChatPromptConfig[] = [
    {
        id: 'study_proposal',
        label: 'Study Proposal',
        description: 'Title, problem statement, related work, proposed solution, and evaluation plan',
        prompt:
            'First check whether there is an actual idea or research topic to work from — ' +
            'either in the editor content above or earlier in our conversation. ' +
            'If there is NONE (the editor is empty and nothing has been discussed yet), do NOT ' +
            'invent a topic or produce a generic proposal. Instead, reply with one short sentence ' +
            'asking me what idea or research topic the study proposal should be about, then stop.\n\n' +
            'Otherwise, generate a complete study proposal grounded in that idea, with these five ' +
            'sections, each introduced by a bold header, in this exact order:\n' +
            '1. **Title** — a concise, descriptive working title for the study.\n' +
            '2. **Problem Statement** — what the problem is, and why it matters to solve it ' +
            '(the potential impact of a solution).\n' +
            '3. **Related Work** — the limitations of existing work, and the resulting opportunity ' +
            'this study addresses.\n' +
            '4. **Proposed Solution** — the novelty relative to related work (how it differs), and ' +
            'why it is potentially better than existing solutions.\n' +
            '5. **Evaluation Plan** — how the approach will be tested, and the metrics that matter.\n' +
            'Where relevant, ground the Related Work and novelty claims in the literature with inline citations.',
    },
];

export type AnnotationConfig =
    | { type: 'distill'; selectedConcepts: string[]; appendExplanations: boolean }
    | { type: 'elaborate'; motivation: string; paperIds: string[]; paperObjects: any[] }
    | { type: 'critique'; mode: 'direct' | 'freeform'; selectedSets: string[]; freeformPrompt: string }
    | { type: 'frame'; selectedIndex: number; refinement: string }
    | { type: 'synthesize'; selectedAnnotationIds: string[]; direction: string }
    | { type: 'infer'; inferenceTypes: string[]; direction: string }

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
        name: 'Research Quality',
        metrics: [
            { name: 'Novelty', description: 'The research presents a new and original contribution to the field.' },
            { name: 'Feasibility', description: 'The research can be completed with available resources and within a reasonable timeframe.' },
            { name: 'Impact', description: "The research's potential to make a significant contribution to its domain." },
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
