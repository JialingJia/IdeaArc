import React, { useCallback, useMemo } from 'react';
import { apiFetch } from './services/api';
import { ReactFlow, Controls, Background, useReactFlow, ReactFlowProvider } from '@xyflow/react';
import { v4 as uuidv4 } from 'uuid';
import '@xyflow/react/dist/style.css';
import { useStore } from './store/useStore';
import { IdeaNode } from './components/canvas_board/IdeaNode';
import { GlobalModals } from './components/Modals';
import { HistoryTracker } from './components/canvas_board/HistoryTracker';
import { useUiStore } from './store/useUiStore';
import { Trash2, StickyNote, MessageSquareShare } from 'lucide-react';

import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { KnowledgeGraphExplorer } from './components/canvas_board/KnowledgeGraphExplorer';

const nodeTypes = {
    ideaNode: IdeaNode,
};

// Global helper to show short-lived graphDelta notification
function GlobalGraphDeltaToast() {
    const graphDelta = useUiStore(state => state.graphDelta);
    const setGraphDelta = useUiStore(state => state.setGraphDelta);

    React.useEffect(() => {
        if (!graphDelta) return;
        const t = setTimeout(() => setGraphDelta(null), 4000);
        return () => clearTimeout(t);
    }, [graphDelta, setGraphDelta]);

    if (!graphDelta) return null;

    const parts: string[] = [];
    if (graphDelta.addedPapers > 0) parts.push(`${graphDelta.addedPapers} paper${graphDelta.addedPapers > 1 ? 's' : ''}`);
    if (graphDelta.addedConcepts > 0) parts.push(`${graphDelta.addedConcepts} concept${graphDelta.addedConcepts > 1 ? 's' : ''}`);

    if (parts.length === 0) return null;

    return (
        <div className="graph-delta-toast">
            📚 {parts.join(' · ')} added to knowledge base
        </div>
    );
}

function TrackerCanvas() {
    const { nodes, edges, onNodesChange, onEdgesChange, addNode, addHistoryLog } = useStore();
    const { screenToFlowPosition } = useReactFlow();

    const onPaneDoubleClick = useCallback(
        (event: React.MouseEvent) => {
            // Only trigger if double clicking on the background pane itself
            if (!(event.target as Element).classList.contains('react-flow__pane')) {
                return;
            }

            // Calculate position based on mouse click
            const position = screenToFlowPosition({
                x: event.clientX,
                y: event.clientY,
            });

            const newNodeId = uuidv4();
            addNode({
                id: newNodeId,
                type: 'ideaNode',
                position,
                style: { width: 250, height: 'auto' }, // Added default shorter width
                data: {
                    title: '',
                    description: '',
                    isExpanded: true,
                    isEditing: true, // Start in editing mode
                },
            });

            addHistoryLog({ type: 'manual', action: 'Created new idea', nodeId: newNodeId });
        },
        [addNode, screenToFlowPosition, addHistoryLog]
    );

    // Compute visible nodes based on isExpanded state
    const { visibleNodes, visibleEdges } = useMemo(() => {
        const visibleNodeIds = new Set<string>();

        // Find root nodes (no incoming edges)
        const incomingCount = new Map<string, number>();
        nodes.forEach(n => incomingCount.set(n.id, 0));
        edges.forEach(edge => {
            incomingCount.set(edge.target, (incomingCount.get(edge.target) || 0) + 1);
        });

        const rootIds = nodes.filter(n => incomingCount.get(n.id) === 0).map(n => n.id);

        // Map edges from source to targets
        const childrenMap = new Map<string, string[]>();
        edges.forEach(edge => {
            if (!childrenMap.has(edge.source)) {
                childrenMap.set(edge.source, []);
            }
            childrenMap.get(edge.source)!.push(edge.target);
        });

        // Traverse down from roots
        const queue = [...rootIds];
        rootIds.forEach(id => visibleNodeIds.add(id));

        while (queue.length > 0) {
            const currentId = queue.shift()!;
            const currentNode = nodes.find(n => n.id === currentId);

            // Only explore children if this node isn't explicitly collapsed
            if (currentNode && currentNode.data.isExpanded) {
                const children = childrenMap.get(currentId) || [];
                children.forEach(childId => {
                    if (!visibleNodeIds.has(childId)) {
                        visibleNodeIds.add(childId);
                        queue.push(childId);
                    }
                });
            }
        }

        const finalVisibleNodes = nodes.filter(n => visibleNodeIds.has(n.id));
        const finalVisibleEdges = edges.filter(e => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target));

        return { visibleNodes: finalVisibleNodes, visibleEdges: finalVisibleEdges };
    }, [nodes, edges]);

    return (
        <div style={{ width: '100vw', height: '100vh' }}>
            <ReactFlow
                nodes={visibleNodes}
                edges={visibleEdges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                nodeTypes={nodeTypes}
                onDoubleClick={onPaneDoubleClick}
                zoomOnDoubleClick={false}
                fitView
            >
                <Background />
                <Controls />
                <HistoryTracker />
                <div style={{
                    position: 'absolute',
                    top: 20,
                    left: 20,
                    zIndex: 10,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px'
                }}>
                    {/* Clear Canvas */}
                    <button
                        onClick={async () => {
                            if (confirm('Are you sure you want to clear the entire canvas and knowledge graph? This cannot be undone.')) {
                                await apiFetch('/api/graph/clear', { method: 'POST' });
                                useStore.getState().clearAllData();
                            }
                        }}
                        style={{
                            padding: '8px',
                            background: '#ffffff',
                            color: '#ef4444',
                            border: '1px solid #fee2e2',
                            borderRadius: '8px',
                            cursor: 'pointer',
                            boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            transition: 'all 0.2s'
                        }}
                        title="Clear Canvas"
                    >
                        <Trash2 size={18} />
                    </button>

                    {/* Import ChatGPT */}
                    <button
                        onClick={() => useUiStore.getState().openModal('chatgpt-import')}
                        style={{
                            padding: '8px',
                            background: '#ffffff',
                            color: '#0ea5e9',
                            border: '1px solid #e0f2fe',
                            borderRadius: '8px',
                            cursor: 'pointer',
                            boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            transition: 'all 0.2s'
                        }}
                        title="Import ChatGPT Conversation"
                    >
                        <MessageSquareShare size={18} />
                    </button>

                    {/* Sticky Memo */}
                    <button
                        onClick={() => {
                            const nodeId = uuidv4();
                            const center = screenToFlowPosition({
                                x: window.innerWidth / 2 - 100,
                                y: window.innerHeight / 2 - 100,
                            });
                            addNode({
                                id: nodeId,
                                type: 'ideaNode',
                                position: center,
                                width: 300,
                                data: {
                                    title: 'New Memo',
                                    description: '<p>Write your thoughts here...</p>',
                                    isExpanded: true,
                                    isEditing: true,
                                    backgroundColor: '#fff9c4',
                                    scaffoldType: 'memo'
                                },
                            });
                            addHistoryLog({ type: 'manual', action: 'Created new memo', nodeId });
                        }}
                        style={{
                            padding: '8px',
                            background: '#ffffff',
                            color: '#64748b',
                            border: '1px solid #e2e8f0',
                            borderRadius: '8px',
                            cursor: 'pointer',
                            boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            transition: 'all 0.2s'
                        }}
                        title="Create Sticky Memo"
                    >
                        <StickyNote size={18} />
                    </button>
                </div>
            </ReactFlow>
        </div>
    );
}

import { DocumentEditor } from './components/DocumentEditor';
import { IdeaTrajectory } from './components/IdeaTrajectory';
import { BaselineChat } from './components/BaselineChat';
import { ReferencesPanel } from './components/ReferencesPanel';
import { Link } from 'react-router-dom';

function EditorWorkspace() {
    return (
        <div className="app-container">
            <DocumentEditor />
            <IdeaTrajectory />
            <GlobalModals />
        </div>
    );
}

function BaselineWorkspace() {
    return (
        <div className="app-container">
            <DocumentEditor isBaseline={true} />
            <BaselineChat />
            {/* GlobalModals left out intentionally since baseline has no popups, or you can include it if needed. We'll leave it out to be safe. */}
        </div>
    );
}

export default function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route path="/" element={<EditorWorkspace />} />
                <Route path="/baseline" element={<BaselineWorkspace />} />
                <Route path="/canvas" element={
                    <ReactFlowProvider>
                        <TrackerCanvas />
                        <GlobalModals />
                        <div style={{ position: 'absolute', bottom: 20, left: 20, zIndex: 100 }}>
                            <Link to="/" style={{ background: '#3b82f6', color: 'white', padding: '8px 16px', borderRadius: '8px', textDecoration: 'none', fontSize: 13, fontWeight: 600, boxShadow: '0 4px 12px rgba(59, 130, 246, 0.3)' }}>
                                Back to Editor
                            </Link>
                        </div>
                    </ReactFlowProvider>
                } />
                <Route path="/graph" element={<KnowledgeGraphExplorer />} />
            </Routes>
            <GlobalGraphDeltaToast />
            <ReferencesPanel />
        </BrowserRouter>
    );
}
