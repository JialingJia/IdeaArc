import { useMemo, useState } from 'react';
import { useEditorStore } from '../store/useEditorStore';
import { History, RotateCcw, Trash2 } from 'lucide-react';

export function IdeaTrajectory() {
    const trajectoryNodes = useEditorStore(state => state.trajectoryNodes);
    const tabs = useEditorStore(state => state.tabs);
    const activeTabId = useEditorStore(state => state.activeTabId);
    const restoreAsNewVersion = useEditorStore(state => state.restoreAsNewVersion);
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);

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

    const handleRestore = (nodeId: string) => {
        if (activeTabId) {
            restoreAsNewVersion(activeTabId, nodeId);
            setPreviewNodeId(null);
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
                                            <div className={`trajectory-dot ${previewNodeId === node.id ? 'previewing' : ''}`} onClick={() => setPreviewNodeId(node.id === previewNodeId ? null : node.id)} title="Click to Preview">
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
                                                    <button className="revert-icon-btn" onClick={() => setPreviewNodeId(node.id)} title="Preview this state">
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
            {previewNodeId && trajectoryNodes[previewNodeId] && (
                <div className="trajectory-preview-panel">
                    <div className="preview-header">
                        <div className="preview-meta">
                            <span className="scaffold-label">{trajectoryNodes[previewNodeId].scaffoldType}</span>
                            <span className="timestamp">{new Date(trajectoryNodes[previewNodeId].timestamp).toLocaleString()}</span>
                        </div>
                        <div className="preview-actions">
                            <button className="btn-primary-small" onClick={() => handleRestore(previewNodeId)}>
                                <RotateCcw size={14} /> Restore as New Version
                            </button>
                            <button className="btn-icon-small" onClick={() => setPreviewNodeId(null)}>
                                <XIcon size={18} />
                            </button>
                        </div>
                    </div>
                    <div className="preview-scroll-area">
                        <div 
                            className="preview-content-rendered prose"
                            dangerouslySetInnerHTML={{ __html: trajectoryNodes[previewNodeId].stateAfter }} 
                        />
                    </div>
                </div>
            )}
        </div>
    );
}

// Helper to use XIcon
const XIcon = ({ size }: { size: number }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
);
