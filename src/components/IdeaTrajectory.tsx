import { useMemo, useState, useRef, useEffect } from 'react';
import { useEditorStore } from '../store/useEditorStore';
import { History, RotateCcw, Trash2, Filter, X, Edit2, Check, ChevronRight, ChevronLeft, Download, Layers, MoreVertical } from 'lucide-react';
import { useUiStore } from '../store/useUiStore';
import HtmlDiff from 'htmldiff-js';
import { apiFetch } from '../services/api';

export function IdeaTrajectory({ isBaseline = false }: { isBaseline?: boolean }) {
    const trajectoryNodes = useEditorStore(state => state.trajectoryNodes);
    const tabs = useEditorStore(state => state.tabs);
    const activeTabId = useEditorStore(state => state.activeTabId);
    const restoreAsNewVersion = useEditorStore(state => state.restoreAsNewVersion);
    const updateTrajectoryEventLabel = useEditorStore(state => state.updateTrajectoryEventLabel);
    const showOnlyCurrentTrajectory = useEditorStore(state => state.showOnlyCurrentTrajectory);
    const setShowOnlyCurrentTrajectory = useEditorStore(state => state.setShowOnlyCurrentTrajectory);
    
    const sidebarCollapsed = useUiStore(state => state.sidebarCollapsed);
    const setSidebarCollapsed = useUiStore(state => state.setSidebarCollapsed);
    const trajectoryMarkersVisible = useUiStore(state => state.trajectoryMarkersVisible);
    const toggleTrajectoryMarkers = useUiStore(state => state.toggleTrajectoryMarkers);

    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [showActionsMenu, setShowActionsMenu] = useState(false);
    const actionsMenuRef = useRef<HTMLDivElement>(null);
    const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
    const [newLabel, setNewLabel] = useState("");

    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (actionsMenuRef.current && !actionsMenuRef.current.contains(e.target as Node)) {
                setShowActionsMenu(false);
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, []);

    const handleExport = () => {
        const exportData = {
            exportedAt: new Date().toISOString(),
            tabs: tabs.map(tab => ({
                id: tab.id,
                title: tab.title,
                colorIndex: tab.colorIndex,
                historyCursor: tab.historyCursor,
            })),
            trajectoryNodes: Object.values(trajectoryNodes).sort((a, b) => a.timestamp - b.timestamp),
        };
        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `idea-trajectory-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, '-')}.json`;
        a.click();
        URL.revokeObjectURL(url);
    };

    const activeTab = tabs.find(t => t.id === activeTabId);

    const { activePathIds, tabMarkers, displayNodes, tabColorMap } = useMemo(() => {
        const nodesList = Object.values(trajectoryNodes).sort((a, b) => b.timestamp - a.timestamp);
        
        const activePath = new Set<string>();
        if (activeTab?.historyCursor) {
            let currId: string | null = activeTab.historyCursor;
            while (currId) {
                activePath.add(currId);
                currId = trajectoryNodes[currId]?.parentId || null;
            }
        }

        // Store tabId per trajectory node, NOT tab.title — so the badge always reads
        // the current live title from `tabs` at render time, not the stale title
        // that existed when addTrajectoryEvent fired (before editor:update-title ran).
        const markers = new Map<string, string[]>();  // nodeId -> tabId[]
        const colorMap = new Map<string, number>();
        tabs.forEach(tab => {
            colorMap.set(tab.id, tab.colorIndex);
            if (tab.historyCursor) {
                const current = markers.get(tab.historyCursor) || [];
                markers.set(tab.historyCursor, [...current, tab.id]);
            }
        });

        const filteredNodes = showOnlyCurrentTrajectory 
            ? nodesList.filter(node => node.tabId === activeTabId || activePath.has(node.id))
            : nodesList;

        return { 
            activePathIds: activePath, 
            tabMarkers: markers,
            displayNodes: filteredNodes,
            tabColorMap: colorMap
        };
    }, [trajectoryNodes, tabs, activeTab, showOnlyCurrentTrajectory, activeTabId]);

    const handleRestore = (nodeId: string) => {
        if (activeTabId) {
            restoreAsNewVersion(activeTabId, nodeId);
            setPreviewNodeId(null);
        }
    };

    const handleSaveLabel = () => {
        if (editingNodeId && newLabel.trim()) {
            updateTrajectoryEventLabel(editingNodeId, newLabel.trim());
            setEditingNodeId(null);
            setNewLabel("");
        }
    };

    return (
        <div className={`idea-trajectory-sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${isBaseline ? 'baseline-embedded' : ''}`}>
            {sidebarCollapsed && !isBaseline && (
                <button
                    className="floating-collapse-btn"
                    onClick={() => setSidebarCollapsed(false)}
                    title="Expand Idea Trajectory"
                >
                    <ChevronLeft size={18} />
                </button>
            )}
            <div className="sidebar-inner">
                <div className="trajectory-header">
                    {!sidebarCollapsed && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <History size={18} />
                            <h3>Idea Trajectory</h3>
                        </div>
                    )}
                    <div style={{ 
                        display: 'flex', 
                        gap: '4px', 
                        marginLeft: sidebarCollapsed ? '0' : 'auto', 
                        width: sidebarCollapsed ? '100%' : 'auto', 
                        justifyContent: sidebarCollapsed ? 'center' : 'flex-end',
                        padding: sidebarCollapsed ? '0 4px' : '0'
                    }}>
                        {!sidebarCollapsed && (
                            <>
                                <button
                                    className={`btn-icon-small ${trajectoryMarkersVisible ? 'active-filter' : ''}`}
                                    title={trajectoryMarkersVisible ? "Hide Scaffold Markers" : "Show Scaffold Markers"}
                                    onClick={toggleTrajectoryMarkers}
                                >
                                    <Layers size={14} />
                                </button>
                                <button
                                    className={`btn-icon-small ${showOnlyCurrentTrajectory ? 'active-filter' : ''}`}
                                    title={showOnlyCurrentTrajectory ? "Show All Trajectories" : "Show Only Current Trajectory"}
                                    onClick={() => setShowOnlyCurrentTrajectory(!showOnlyCurrentTrajectory)}
                                >
                                    <Filter size={14} />
                                </button>
                                <div style={{ position: 'relative' }} ref={actionsMenuRef}>
                                    <button
                                        className={`btn-icon-small ${showActionsMenu ? 'active-filter' : ''}`}
                                        title="More actions"
                                        onClick={() => setShowActionsMenu(v => !v)}
                                    >
                                        <MoreVertical size={14} />
                                    </button>
                                    {showActionsMenu && (
                                        <div className="trajectory-actions-dropdown">
                                            <button
                                                onClick={() => { handleExport(); setShowActionsMenu(false); }}
                                                disabled={Object.keys(trajectoryNodes).length === 0}
                                            >
                                                <Download size={13} /> Export JSON
                                            </button>
                                            <button
                                                style={{ color: '#ef4444' }}
                                                onClick={async () => {
                                                    setShowActionsMenu(false);
                                                    if (confirm('Are you sure you want to clear all tabs, history, AND the knowledge graph? This cannot be undone.')) {
                                                        try {
                                                            await apiFetch('/api/graph/clear', { method: 'POST' });
                                                        } catch(err) {
                                                            console.error("Failed to clear knowledge graph", err);
                                                        }
                                                        useEditorStore.getState().resetSession();
                                                    }
                                                }}
                                            >
                                                <Trash2 size={13} /> Clear Session
                                            </button>
                                        </div>
                                    )}
                                </div>
                            </>
                        )}
                        <button 
                            className="btn-icon-small collapse-btn"
                            title={sidebarCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
                            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                        >
                            {sidebarCollapsed ? <ChevronLeft size={18} /> : <ChevronRight size={18} />}
                        </button>
                    </div>
                </div>
                
                {!sidebarCollapsed && (
                    <div className="trajectory-content">
                        {displayNodes.length === 0 ? (
                            <div className="empty-trajectory">
                                <p>{showOnlyCurrentTrajectory ? "No operations in this trajectory." : "No AI scaffolding operations applied yet."}</p>
                                <p>Highlight text or use the toolbar to generate ideas.</p>
                            </div>
                        ) : (
                            <div className="trajectory-timeline">
                                {displayNodes.map((node, index) => {
                                    const isNodeInActivePath = activePathIds.has(node.id);
                                    const markers = tabMarkers.get(node.id) || [];
                                    
                                    const nextNode = displayNodes[index + 1];
                                    const hasConnector = nextNode && (
                                        node.parentId === nextNode.id || 
                                        (node.tabId === nextNode.tabId && activePathIds.has(node.id) && activePathIds.has(nextNode.id))
                                    );

                                    const isBranched = nextNode && node.parentId === nextNode.id && node.tabId !== nextNode.tabId;

                                    return (
                                        <div key={node.id} className="trajectory-node-row">
                                            <div className={`trajectory-item ${isNodeInActivePath ? 'active-path' : ''}`}>
                                                <div className="dot-container">
                                                     <div className={`trajectory-dot trajectory-color-${tabColorMap.get(node.tabId) ?? 0} ${previewNodeId === node.id ? 'previewing' : ''}`} onClick={() => setPreviewNodeId(node.id === previewNodeId ? null : node.id)} title="Click to Preview">
                                                        <div className="dot-inner" />
                                                    </div>
                                                    {hasConnector && (
                                                         <div className={`trajectory-connector trajectory-color-${tabColorMap.get(node.tabId) ?? 0} ${isBranched ? 'branched' : ''} ${isNodeInActivePath && activePathIds.has(nextNode.id) ? 'active-connector' : ''}`} />
                                                    )}
                                                </div>
                                                
                                                <div className="trajectory-details">
                                                    <div className="trajectory-meta">
                                                        <span className={`trajectory-version trajectory-color-${tabColorMap.get(node.tabId) ?? 0}`}>v{node.version ?? '—'}</span>
                                                        {editingNodeId === node.id ? (
                                                            <div className="label-edit-container">
                                                                <input 
                                                                    autoFocus
                                                                    className="label-edit-input"
                                                                    value={newLabel}
                                                                    onChange={(e) => setNewLabel(e.target.value)}
                                                                    onKeyDown={(e) => {
                                                                        if (e.key === 'Enter') handleSaveLabel();
                                                                        if (e.key === 'Escape') setEditingNodeId(null);
                                                                    }}
                                                                />
                                                                <button className="btn-save-label" onClick={handleSaveLabel}><Check size={12} /></button>
                                                                <button className="btn-cancel-label" onClick={() => setEditingNodeId(null)}><X size={12} /></button>
                                                            </div>
                                                        ) : (
                                                            <span className={`scaffold-label trajectory-color-${tabColorMap.get(node.tabId) ?? 0}`}>{node.scaffoldType}</span>
                                                        )}
                                                        <span className="timestamp">{new Date(node.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                                                        {!editingNodeId && (
                                                            <div className="trajectory-actions-inline">
                                                                <button 
                                                                    className="edit-label-btn" 
                                                                    onClick={() => {
                                                                        setEditingNodeId(node.id);
                                                                        setNewLabel(node.scaffoldType);
                                                                    }}
                                                                    title="Edit label"
                                                                >
                                                                    <Edit2 size={10} />
                                                                </button>
                                                                {node.id !== activeTab?.historyCursor && (
                                                                    <button className="revert-icon-btn" onClick={() => setPreviewNodeId(node.id)} title="Preview this state">
                                                                        <RotateCcw size={12} />
                                                                    </button>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                    
                                                    {markers.length > 0 && (
                                                        <div className="tab-markers">
                                                            {markers.map(tabId => {
                                                                // Resolve live title at render time — not from memo
                                                                const tab = tabs.find(t => t.id === tabId);
                                                                const label = tab?.title || 'Untitled';
                                                                return (
                                                                    <span key={tabId} className={`tab-badge trajectory-color-${tabColorMap.get(node.tabId) ?? 0}`} title={label}>{label}</span>
                                                                );
                                                            })}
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
                )}
            </div>

            {previewNodeId && trajectoryNodes[previewNodeId] && !sidebarCollapsed && (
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
                                <X size={18} />
                            </button>
                        </div>
                    </div>
                    <div className="preview-scroll-area">
                        <div 
                            className="preview-content-rendered prose diff-view"
                            dangerouslySetInnerHTML={{ 
                                __html: activeTab?.content 
                                    ? HtmlDiff.execute(activeTab.content, trajectoryNodes[previewNodeId].stateAfter)
                                    : trajectoryNodes[previewNodeId].stateAfter 
                            }} 
                        />
                    </div>
                </div>
            )}
        </div>
    );
};
