import { useMemo } from 'react';
import { useEditorStore } from '../store/useEditorStore';
import { History, RotateCcw, Trash2 } from 'lucide-react';

export function IdeaTrajectory() {
    const trajectoryNodes = useEditorStore(state => state.trajectoryNodes);
    const tabs = useEditorStore(state => state.tabs);
    const activeTabId = useEditorStore(state => state.activeTabId);
    const revertToState = useEditorStore(state => state.revertToState);

    const activeTab = tabs.find(t => t.id === activeTabId);

    const { sortedNodes, activePathIds, tabMarkers } = useMemo(() => {
        const nodesList = Object.values(trajectoryNodes).sort((a, b) => b.timestamp - a.timestamp);
        
        const activePath = new Set<string>();
        if (activeTab?.historyCursor) {
            let currId: string | null = activeTab.historyCursor;
            while (currId) {
                activePath.add(currId);
                currId = trajectoryNodes[currId]?.parentId || null;
            }
        }

        const markers = new Map<string, string[]>();
        tabs.forEach(tab => {
            if (tab.historyCursor) {
                const current = markers.get(tab.historyCursor) || [];
                markers.set(tab.historyCursor, [...current, tab.title || 'Untitled']);
            }
        });

        return { sortedNodes: nodesList, activePathIds: activePath, tabMarkers: markers };
    }, [trajectoryNodes, tabs, activeTab]);

    const handleRevert = (nodeId: string) => {
        if (confirm('Are you sure you want to revert the current document tab to this state?')) {
            if (activeTabId) {
                revertToState(activeTabId, nodeId);
            }
        }
    };

    return (
        <div className="idea-trajectory-sidebar">
            <div className="trajectory-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <History size={18} />
                    <h3>Idea Trajectory</h3>
                </div>
                <button 
                    className="btn-icon-small" 
                    title="Clear Session (New Project)" 
                    style={{ color: '#ef4444' }}
                    onClick={() => {
                        if (confirm('Are you sure you want to clear all tabs and history? This cannot be undone.')) {
                            useEditorStore.getState().resetSession();
                        }
                    }}
                >
                    <Trash2 size={16} />
                </button>
            </div>
            
            <div className="trajectory-content">
                {sortedNodes.length === 0 ? (
                    <div className="empty-trajectory">
                        <p>No AI scaffolding operations applied yet.</p>
                        <p>Highlight text or use the toolbar to generate ideas.</p>
                    </div>
                ) : (
                    <div className="trajectory-timeline">
                        {sortedNodes.map((node, index) => {
                            const isNodeInActivePath = activePathIds.has(node.id);
                            const markers = tabMarkers.get(node.id) || [];
                            
                            // To keep it simple and lightweight as requested:
                            // We draw a connector if the NEXT node in the timeline is the parent
                            // OR if the next node is part of the same "branch" (same tab trajectory)
                            const nextNode = sortedNodes[index + 1];
                            const hasConnector = nextNode && (
                                node.parentId === nextNode.id || 
                                (node.tabId === nextNode.tabId && activePathIds.has(node.id) && activePathIds.has(nextNode.id))
                            );

                            const isBranched = nextNode && node.parentId === nextNode.id && node.tabId !== nextNode.tabId;

                            return (
                                <div key={node.id} className="trajectory-node-row">
                                    <div className={`trajectory-item ${isNodeInActivePath ? 'active-path' : ''}`}>
                                        <div className="dot-container">
                                            <div className="trajectory-dot" onClick={() => handleRevert(node.id)} title="Click to Revert">
                                                <div className="dot-inner" />
                                            </div>
                                            {hasConnector && (
                                                <div className={`trajectory-connector ${isBranched ? 'branched' : ''} ${isNodeInActivePath && activePathIds.has(nextNode.id) ? 'active-connector' : ''}`} />
                                            )}
                                        </div>
                                        
                                        <div className="trajectory-details">
                                            <div className="trajectory-meta">
                                                <span className="scaffold-label">{node.scaffoldType}</span>
                                                <span className="timestamp">{new Date(node.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                                                {node.id !== activeTab?.historyCursor && (
                                                    <button className="revert-icon-btn" onClick={() => handleRevert(node.id)} title="Revert to this state">
                                                        <RotateCcw size={12} />
                                                    </button>
                                                )}
                                            </div>
                                            
                                            {markers.length > 0 && (
                                                <div className="tab-markers">
                                                    {markers.map(title => (
                                                        <span key={title} className="tab-badge" title={title}>{title}</span>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}
