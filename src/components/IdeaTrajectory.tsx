import { useMemo, useState } from 'react';
import { useEditorStore } from '../store/useEditorStore';
import { TrajectoryNode } from '../types';
import { History, GitBranch, RotateCcw, ChevronDown, ChevronRight, Trash2 } from 'lucide-react';

// Helper to render HTML safely or strip it for a short preview
const stripHtml = (html: string) => {
    const tmp = document.createElement('DIV');
    tmp.innerHTML = html;
    return tmp.textContent || tmp.innerText || '';
};

function TrajectoryTreeNode({ node, childrenMap, depth = 0 }: { node: TrajectoryNode, childrenMap: Map<string, string[]>, depth?: number }) {
    const revertToState = useEditorStore(state => state.revertToState);
    const tabs = useEditorStore(state => state.tabs);
    
    // Determine if this node is the active history cursor in any tab
    const isActive = tabs.some(t => t.historyCursor === node.id);
    const [expanded, setExpanded] = useState(true);

    const children = childrenMap.get(node.id) || [];

    const handleRevert = () => {
        if (confirm('Are you sure you want to revert the current document tab to this state?')) {
            const activeTabId = useEditorStore.getState().activeTabId;
            if (activeTabId) {
                revertToState(activeTabId, node.id);
            }
        }
    };

    return (
        <div className={`trajectory-tree-node depth-${depth}`}>
            <div className={`trajectory-card ${isActive ? 'active' : ''}`}>
                <div className="card-header" onClick={() => setExpanded(!expanded)}>
                    <div className="card-title">
                        {children.length > 0 ? (
                            expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />
                        ) : (
                            <div style={{ width: 14 }} />
                        )}
                        <GitBranch size={14} />
                        <span className="scaffold-label">{node.scaffoldType}</span>
                    </div>
                    <span className="timestamp">{new Date(node.timestamp).toLocaleTimeString()}</span>
                </div>
                
                {expanded && (
                    <div className="card-body">
                        <div className="preview-text">
                            <strong>After:</strong> {stripHtml(node.stateAfter).substring(0, 100)}...
                        </div>
                        <div className="card-actions">
                            <button className="revert-btn" onClick={handleRevert} title="Revert Document to this State">
                                <RotateCcw size={12} /> Revert
                            </button>
                        </div>
                    </div>
                )}
            </div>

            {expanded && children.length > 0 && (
                <div className="tree-children">
                    {children.map(childId => (
                        <TrajectoryTreeNode 
                            key={childId} 
                            node={useEditorStore.getState().trajectoryNodes[childId]} 
                            childrenMap={childrenMap} 
                            depth={depth + 1} 
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

export function IdeaTrajectory() {
    const trajectoryNodes = useEditorStore(state => state.trajectoryNodes);

    // Build tree
    const { roots, childrenMap } = useMemo(() => {
        const rootNodes: string[] = [];
        const cmap = new Map<string, string[]>();

        Object.values(trajectoryNodes).forEach(node => {
            if (!node.parentId) {
                rootNodes.push(node.id);
            } else {
                if (!cmap.has(node.parentId)) cmap.set(node.parentId, []);
                cmap.get(node.parentId)!.push(node.id);
            }
        });

        // Sort roots by timestamp
        rootNodes.sort((a, b) => trajectoryNodes[b].timestamp - trajectoryNodes[a].timestamp);

        return { roots: rootNodes, childrenMap: cmap };
    }, [trajectoryNodes]);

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
                {roots.length === 0 ? (
                    <div className="empty-trajectory">
                        <p>No AI scaffolding operations applied yet.</p>
                        <p>Highlight text or use the toolbar to generate ideas.</p>
                    </div>
                ) : (
                    <div className="trajectory-tree-container">
                        {roots.map(rootId => (
                            <TrajectoryTreeNode 
                                key={rootId} 
                                node={trajectoryNodes[rootId]} 
                                childrenMap={childrenMap} 
                            />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
