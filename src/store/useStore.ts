import { create } from 'zustand';
import { applyNodeChanges, applyEdgeChanges } from '@xyflow/react';
import { v4 as uuidv4 } from 'uuid';
import { AppState, IdeaNodeType, Edge } from '../types';

export const useStore = create<AppState>((set, get) => ({
    nodes: [
        {
            id: 'shortcut-node-initial',
            type: 'ideaNode',
            position: { x: 300, y: 150 },
            data: {
                title: 'Welcome to IdeaTracker! 💡',
                description: '<p>Double-click anywhere to create a new idea node.</p><h3>Keyboard Shortcuts:</h3><ul><li><strong>Bold</strong>: <code>Cmd+B</code> / <code>Ctrl+B</code></li><li><em>Italic</em>: <code>Cmd+I</code> / <code>Ctrl+I</code></li><li><strike>Strikethrough</strike>: <code>Cmd+Shift+X</code></li></ul><h3>Math Support:</h3><ul><li>Inline math: <code>$E=mc^2$</code></li><li>Block math: <code>$$a^2 + b^2 = c^2$$</code></li></ul>',
                isExpanded: true,
                isEditing: false,
                backgroundColor: '#fff9c4'
            }
        }
    ],
    edges: [],
    history: [],

    onNodesChange: (changes) => {
        set({
            nodes: applyNodeChanges(changes, get().nodes) as IdeaNodeType[],
        });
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
    }
}));
