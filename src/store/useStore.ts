import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { applyNodeChanges, applyEdgeChanges } from '@xyflow/react';
import { v4 as uuidv4 } from 'uuid';
import { AppState, IdeaNodeType, Edge } from '../types';

export const useStore = create<AppState>()(
    persist(
        (set, get) => ({
            nodes: [
                {
                    id: 'shortcut-node-initial',
                    type: 'ideaNode',
                    position: { x: 300, y: 150 },
                    data: {
                        title: 'Welcome to IdeaTracker! 💡',
                        description: '<p>Double-click anywhere to create a new idea node. You can use the following scaffolding functions to help you develop your ideas:</p><h3>Scaffolding Functions:</h3><ul><li><strong>Distill</strong>: breaks a concept into sub-dimensional parts.</li><li><strong>Elevate</strong>: abstracts a concept to higher-level themes.</li><li><strong>Reframe</strong>: moves an idea across research domains.</li><li><strong>Elaborate</strong>: synthesizes your idea with academic papers.</li><li><strong>Critique</strong>: evaluates ideas against specific criteria.</li><li><strong>Revise</strong>: improves writing style and academic rigor.</li><li><strong>Associate</strong>: explore analogies with other fields via dialogue.</li><li><strong>Outside the Box</strong>: identifies and tests core assumptions.</li></ul><h3>Keyboard Shortcuts:</h3><ul><li><strong>Bold</strong>: <code>Cmd+B</code> / <code>Ctrl+B</code></li><li><em>Italic</em>: <code>Cmd+I</code> / <code>Ctrl+I</code></li><li><strike>Strikethrough</strike>: <code>Cmd+Shift+X</code></li></ul><h3>Math Support:</h3><ul><li>Inline math: <code>$E=mc^2$</code></li><li>Block math: <code>$$a^2 + b^2 = c^2$$</code></li></ul>',
                        isExpanded: true,
                        isEditing: false,
                        backgroundColor: '#fff9c4'
                    },
                    width: 450,
                    height: 600
                }
            ],
            edges: [],
            history: [],

            onNodesChange: (changes) => {
                const currentNodes = get().nodes;
                const nextNodes = applyNodeChanges(changes, currentNodes) as IdeaNodeType[];

                // History Logging for Deletions
                changes.forEach(change => {
                    if (change.type === 'remove') {
                        const deletedNode = currentNodes.find(n => n.id === change.id);
                        if (deletedNode) {
                            const label = deletedNode.data.scaffoldType === 'memo' ? 'memo' : 'idea';
                            get().addHistoryLog({
                                type: 'manual',
                                action: `Deleted ${label}: "${deletedNode.data.title || 'Untitled'}"`,
                                nodeId: deletedNode.id
                            });
                        }
                    }
                });

                set({ nodes: nextNodes });
            },

            onEdgesChange: (changes) => {
                set({
                    edges: applyEdgeChanges(changes, get().edges) as Edge[],
                });
            },

            addNode: (node) => {
                set({ nodes: [...get().nodes, node] });
            },

            updateNodeData: (id, data) => {
                set({
                    nodes: get().nodes.map((node) => {
                        if (node.id === id) {
                            return { ...node, data: { ...node.data, ...data } };
                        }
                        return node;
                    }),
                });
            },

            addEdge: (edge) => {
                set({ edges: [...get().edges, edge] });
            },

            addHistoryLog: (log) => {
                const newLog = {
                    ...log,
                    id: uuidv4(),
                    timestamp: Date.now(),
                };
                set({ history: [newLog, ...get().history] });
            },

            toggleNodeExpansion: (id) => {
                const node = get().nodes.find(n => n.id === id);
                if (node) {
                    get().updateNodeData(id, { isExpanded: !node.data.isExpanded });
                }
            },

            clearAllData: () => {
                set({
                    nodes: [
                        {
                            id: 'shortcut-node-initial',
                            type: 'ideaNode',
                            position: { x: 300, y: 150 },
                            data: {
                                title: 'Welcome to IdeaTracker! 💡',
                                description: '<p>Double-click anywhere to create a new idea node. You can use the following scaffolding functions to help you develop your ideas:</p><h3>Scaffolding Functions:</h3><ul><li><strong>Distill</strong>: breaks a concept into sub-dimensional parts.</li><li><strong>Elevate</strong>: abstracts a concept to higher-level themes.</li><li><strong>Reframe</strong>: moves an idea across research domains.</li><li><strong>Elaborate</strong>: synthesizes your idea with academic papers.</li><li><strong>Critique</strong>: evaluates ideas against specific criteria.</li><li><strong>Revise</strong>: improves writing style and academic rigor.</li><li><strong>Associate</strong>: explore analogies with other fields via dialogue.</li><li><strong>Outside the Box</strong>: identifies and tests core assumptions.</li></ul><h3>Keyboard Shortcuts:</h3><ul><li><strong>Bold</strong>: <code>Cmd+B</code> / <code>Ctrl+B</code></li><li><em>Italic</em>: <code>Cmd+I</code> / <code>Ctrl+I</code></li><li><strike>Strikethrough</strike>: <code>Cmd+Shift+X</code></li></ul><h3>Math Support:</h3><ul><li>Inline math: <code>$E=mc^2$</code></li><li>Block math: <code>$$a^2 + b^2 = c^2$$</code></li></ul>',
                                isExpanded: true,
                                isEditing: false,
                                backgroundColor: '#fff9c4'
                            },
                            width: 450,
                            height: 600
                        }
                    ],
                    edges: [],
                    history: []
                });
            }
        }),
        {
            name: 'ideatracker-canvas-storage',
        }
    )
);
