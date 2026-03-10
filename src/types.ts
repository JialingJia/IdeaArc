import { Node, Edge as EdgeType } from '@xyflow/react';

export interface IdeaData extends Record<string, unknown> {
    title: string;
    description: string;
    isExpanded: boolean;
    isEditing?: boolean;
    scaffoldType?: string;
    backgroundColor?: string;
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
    onNodesChange: (changes: any) => void;
    onEdgesChange: (changes: any) => void;
    addNode: (node: IdeaNodeType) => void;
    updateNodeData: (id: string, data: Partial<IdeaData>) => void;
    addEdge: (edge: Edge) => void;
    addHistoryLog: (log: Omit<OperationLog, 'id' | 'timestamp'>) => void;
    toggleNodeExpansion: (id: string) => void;
    clearAllData: () => void;
}
