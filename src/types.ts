import { Node, Edge as EdgeType, NodeChange, EdgeChange } from '@xyflow/react';

export interface RefEntry {
    paperId: string;
    authors: string[];
    year: number | null;
    title: string;
    venue: string;
    url?: string;
}

export interface IdeaData extends Record<string, unknown> {
    title: string;
    description: string;
    isExpanded: boolean;
    isEditing?: boolean;
    scaffoldType?: string;
    backgroundColor?: string;
    references?: RefEntry[];
    critiquePayload?: {
        sourceNodeId: string;
        criteria: { name: string; description: string }[];
    };
    abstractsContext?: {
        abstracts: string;
        references: string;
        count: number;
    };
}

export type IdeaNodeType = Node<IdeaData, 'ideaNode'>;
export type Edge = EdgeType;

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

export interface OperationLog {
    id: string;
    timestamp: number;
    type: 'manual' | 'ai';
    action: string;
    nodeId: string;
}

export interface AppState {
    nodes: IdeaNodeType[];
    edges: Edge[];
    history: OperationLog[];
    onNodesChange: (changes: NodeChange[]) => void;
    onEdgesChange: (changes: EdgeChange[]) => void;
    addNode: (node: IdeaNodeType) => void;
    updateNodeData: (id: string, data: Partial<IdeaData>) => void;
    addEdge: (edge: Edge) => void;
    addHistoryLog: (log: Omit<OperationLog, 'id' | 'timestamp'>) => void;
    toggleNodeExpansion: (id: string) => void;
    clearAllData: () => void;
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

export type InferenceType = 'research_questions' | 'hypotheses' | 'methodology' | 'contributions';

export type AnnotationConfig =
    | { type: 'distill'; selectedConcepts: string[]; appendExplanations: boolean }
    | { type: 'elaborate'; motivation: string; paperIds: string[]; paperObjects: any[] }
    | { type: 'critique'; criteria: { name: string; description: string }[] }
    | { type: 'frame'; selectedIndex: number; refinement: string }
    | { type: 'synthesize'; selectedAnnotationIds: string[]; direction: string }
    | { type: 'infer'; inferenceTypes: InferenceType[]; direction: string }

export interface Annotation {
    id: string;
    tabId: string;
    functionType: FunctionType;
    selectedText: string;
    loadingState: 'idle' | 'loading' | 'ready' | 'error';
    options: any;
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
