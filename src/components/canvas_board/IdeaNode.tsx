import React, { useEffect, useState, useMemo } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import { v4 as uuidv4 } from 'uuid';
import { MathExtension } from '@aarkue/tiptap-math-extension';
import { useStore } from '../../store/useStore';
import { Handle, Position, NodeToolbar, NodeResizer } from '@xyflow/react';
import { IdeaNodeType } from '../../types';
import { useUiStore } from '../../store/useUiStore';
import {
    Wand2, ArrowUpCircle, Edit3,
    GitMerge, PlusCircle, CheckSquare, Link as LinkIcon, Lightbulb, RefreshCw
} from 'lucide-react';
import { transformCitations, mergeReferences, stripLegacyRefsBlocks } from '../../utils';
import { CitationMark } from '../../tiptap/CitationMark';
import type { RefEntry } from '../../types';
import { apiFetch } from '../../services/api';

export function IdeaNode({ id, data, selected }: { id: string, data: IdeaNodeType['data'], selected?: boolean }) {
    const nodes = useStore(state => state.nodes);
    const updateNodeData = useStore(state => state.updateNodeData);
    const toggleNodeExpansion = useStore(state => state.toggleNodeExpansion);
    const edges = useStore(state => state.edges);
    const openModal = useUiStore(state => state.openModal);
    const setGraphDelta = useUiStore(state => state.setGraphDelta);

    const [localSelectedText, setLocalSelectedText] = useState('');
    const [isRefreshing, setIsRefreshing] = useState(false);
    const contentOnFocus = React.useRef<string>('');
    const addHistoryLog = useStore(state => state.addHistoryLog);

    const handleRefreshCritique = async (e: React.MouseEvent) => {
        e.stopPropagation();
        if (!data.critiquePayload) return;

        const sourceNode = nodes.find(n => n.id === data.critiquePayload?.sourceNodeId);
        if (!sourceNode) {
            alert("Original idea node not found.");
            return;
        }

        setIsRefreshing(true);
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'critique',
                    nodeContent: { title: sourceNode.data.title, description: sourceNode.data.description },
                    userInput: data.critiquePayload.criteria,
                    context: { nodeId: sourceNode.id }
                })
            });
            const resData = await res.json();
            const output = resData.payload?.output;
            const refsStructured: RefEntry[] = resData.payload?.refsStructured || [];

            if (Array.isArray(output)) {
                let outHtml = `<h1>Critique Summary</h1>` + output.map((c: any, idx: number) => {
                    const critDef = data.critiquePayload?.criteria.find((cl: any) => cl.name === c.criterion) || data.critiquePayload?.criteria[idx];
                    const descHtml = critDef?.description ? `<p><em>${critDef.description}</em></p>` : '';
                    return `<h3>${c.criterion || 'Criterion'}</h3>${descHtml}<p>${c.critique}</p>`;
                }).join('');
                outHtml = transformCitations(outHtml, refsStructured);
                const mergedRefs = mergeReferences(data.references, refsStructured);
                updateNodeData(id, { references: mergedRefs });
                useUiStore.getState().setActiveReferences(mergedRefs);
                editor?.commands.setContent(outHtml);
                addHistoryLog({ type: 'ai', action: 'Refreshed critique result', nodeId: id });
            }
        } catch (error) {
            console.error("Failed to refresh critique", error);
        } finally {
            setIsRefreshing(false);
        }
    };

    // Initial content setup for Tiptap
    const initialContent = useMemo(() => {
        let content = '';
        if (data.title) {
            content += `<h1>${data.title}</h1>`;
        }
        if (data.description) {
            // Strip any legacy references block that may have been stored previously.
            content += stripLegacyRefsBlocks(data.description);
        }
        return content;
    }, []); // Only run once on mount

    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                heading: {
                    levels: [1, 2, 3]
                }
            }),
            MathExtension.configure({
                evaluation: false,
            }),
            Link.configure({
                openOnClick: true,
                autolink: true,
                HTMLAttributes: {
                    target: '_blank',
                    rel: 'noopener noreferrer',
                },
            }),
            CitationMark,
        ],
        content: initialContent,
        onUpdate: ({ editor }) => {
            const html = editor.getHTML();

            // Split the first heading (title) from the rest (description HTML).
            // This preserves ALL HTML content including refs-block, so it is never
            // stripped when the user edits the node.
            const titleMatch = html.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
            const newTitle = titleMatch
                ? titleMatch[1].replace(/<[^>]*>/g, '')  // plain text for the title
                : '';
            const newDesc = titleMatch ? html.slice(titleMatch[0].length) : html;

            updateNodeData(id, { title: newTitle, description: newDesc });
        },
        onFocus: ({ editor }) => {
            contentOnFocus.current = editor.getHTML();
        },
        onBlur: ({ editor }) => {
            const finalContent = editor.getHTML();
            if (finalContent !== contentOnFocus.current) {
                const label = data.scaffoldType === 'memo' ? 'memo' : 'idea';
                addHistoryLog({
                    type: 'manual',
                    action: `Edited ${label} content`,
                    nodeId: id
                });
            }
        },
        onSelectionUpdate: ({ editor }) => {
            const text = editor.state.doc.textBetween(
                editor.state.selection.from,
                editor.state.selection.to,
                ' '
            );
            setLocalSelectedText(text);
        }
    });

    useEffect(() => {
        if (data.isEditing && editor) {
            // Give the editor a tiny delay to ensure it's fully mounted in the DOM
            // before attempting to set content and focus.
            setTimeout(() => {
                if (data.title === '' && data.description === '') {
                    // Insert a default heading if it's completely empty and focus at the end
                    editor.chain().setContent('<h1></h1>').focus('end').run();
                } else {
                    editor.commands.focus('end');
                }
                updateNodeData(id, { isEditing: false });
            }, 50);
        }
    }, [data.isEditing, editor, id, updateNodeData]);

    // Autosave sync to backend Knowledge Graph
    useEffect(() => {
        // Debounce the save to prevent flooding the backend on every keystroke
        const timer = setTimeout(async () => {
            // Only auto-save if we have at least a non-empty string in title or description 
            // to avoid syncing purely empty states immediately on mount if unnecessary.
            // We still want to sync if it was cleared out.
            if (data.title === undefined && data.description === undefined) return;

            try {
                await apiFetch('/api/graph/node/upsert', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        nodeId: id,
                        title: data.title || '',
                        description: data.description || '',
                        references: data.references || []
                    })
                });
            } catch (err) {
                console.error("Autosave to graph failed:", err);
            }
        }, 1000); // 1-second debounce

        return () => clearTimeout(timer);
    }, [id, data.title, data.description, data.references]);


    useEffect(() => {
        const handleAppend = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, content: string, refsStructured?: RefEntry[] }>;
            if (customEvent.detail.nodeId === id && editor) {
                editor.commands.insertContentAt(editor.state.doc.content.size - 1, customEvent.detail.content);
                updateNodeData(id, { description: editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n') });
                if (customEvent.detail.refsStructured && customEvent.detail.refsStructured.length) {
                    const merged = mergeReferences(data.references, customEvent.detail.refsStructured);
                    updateNodeData(id, { references: merged });
                    useUiStore.getState().setActiveReferences(merged);
                }
            }
        };

        const handleReplace = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, content: string, refsStructured?: RefEntry[] }>;
            if (customEvent.detail.nodeId === id && editor) {
                // Replace the last known selection
                editor.chain()
                    .focus()
                    .insertContentAt(
                        { from: editor.state.selection.from, to: editor.state.selection.to },
                        customEvent.detail.content
                    )
                    .run();
                updateNodeData(id, { description: editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n') });
                if (customEvent.detail.refsStructured && customEvent.detail.refsStructured.length) {
                    const merged = mergeReferences(data.references, customEvent.detail.refsStructured);
                    updateNodeData(id, { references: merged });
                    useUiStore.getState().setActiveReferences(merged);
                }
            }
        };

        window.addEventListener('editor:append', handleAppend);
        window.addEventListener('editor:replace', handleReplace);
        return () => {
            window.removeEventListener('editor:append', handleAppend);
            window.removeEventListener('editor:replace', handleReplace);
        };
    }, [editor, id, updateNodeData]);

    // Delegated click handler for inline citations inside this node's editor.
    useEffect(() => {
        if (!editor || editor.isDestroyed) return;
        let root: HTMLElement | null = null;
        try { root = editor.view?.dom as HTMLElement | null; } catch { root = null; }
        if (!root) return;
        const onClick = (e: Event) => {
            const target = e.target as HTMLElement | null;
            if (!target) return;
            const cite = target.closest('cite.inline-citation') as HTMLElement | null;
            if (!cite) return;
            const pid = cite.getAttribute('data-paper-id');
            if (!pid) return;
            e.preventDefault();
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent('refs:focus', { detail: { paperId: pid } }));
        };
        root.addEventListener('click', onClick);
        return () => { root?.removeEventListener('click', onClick); };
    }, [editor]);

    // When this node becomes selected, publish its refs to the floating panel.
    useEffect(() => {
        if (selected) {
            useUiStore.getState().setActiveReferences(data.references || []);
        }
    }, [selected, data.references]);

    const onDotClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        toggleNodeExpansion(id);
    };

    const handleReviseFromCritique = async (e: React.MouseEvent) => {
        e.stopPropagation();
        if (data.scaffoldType !== 'critique') return;

        // Use critiquePayload.sourceNodeId (most reliable), fall back to edge traversal
        let parentId: string | undefined = data.critiquePayload?.sourceNodeId;
        if (!parentId) {
            const incomingEdge = edges.find(edge => edge.target === id);
            parentId = incomingEdge?.source;
        }
        if (!parentId) {
            alert("Parent idea node not found.");
            return;
        }

        const parentNode = nodes.find(n => n.id === parentId);
        if (!parentNode) {
            alert("Parent idea content not found.");
            return;
        }

        setIsRefreshing(true);
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'critique-revise',
                    nodeContent: { title: data.title, description: data.description },
                    userInput: {},
                    context: {
                        nodeId: id,
                        parentId: parentId,
                        parentContent: { title: parentNode.data.title, description: parentNode.data.description }
                    }
                })
            });
            const resData = await res.json();
            if (resData.graphDelta) setGraphDelta(resData.graphDelta);
            console.log('[critique-revise] backend response:', resData);

            const output = resData.payload?.output;
            if (!output) {
                console.error('[critique-revise] No output in response:', resData);
                alert("Revision failed: no output from AI. Check console for details.");
                return;
            }

            const { title, description } = output;
            const refsStructured: RefEntry[] = resData.payload?.refsStructured || [];
            const newNodeId = uuidv4();
            const transformedDescription = transformCitations(description || '', refsStructured);

            const critiqueNode = nodes.find(n => n.id === id);
            const newNode = {
                id: newNodeId,
                type: 'ideaNode',
                position: {
                    x: (critiqueNode?.position.x ?? parentNode.position.x) + 300,
                    y: (critiqueNode?.position.y ?? parentNode.position.y) + 300
                },
                data: {
                    title,
                    description: transformedDescription,
                    isExpanded: true,
                    isEditing: false,
                    scaffoldType: 'iteration',
                    references: refsStructured,
                },
                width: 450,
                height: 600
            };

            useStore.getState().addNode(newNode as any);
            useStore.getState().addEdge({
                id: uuidv4(),
                source: id, // Link to the critique node directly
                target: newNodeId,
                label: 'revision'
            });
            if (refsStructured && refsStructured.length) {
                useUiStore.getState().setActiveReferences(refsStructured);
            }
            addHistoryLog({ type: 'ai', action: 'Applied critique revision', nodeId: newNodeId });

            // --- LINKING TO BACKEND GRAPH ---
            // 1. Link parent idea (source of critique) to new idea
            apiFetch('/api/graph/link-batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sourceId: parentId,
                    sourceContent: { title: parentNode.data.title, description: parentNode.data.description },
                    targetIds: [newNodeId],
                    edgeType: "spawned_from"
                })
            }).catch(console.error);

            // 2. Link ReAct-selected papers to new idea
            const extraPaperIds = resData.payload?.paperIds || [];
            if (extraPaperIds.length > 0) {
                apiFetch('/api/graph/link-batch', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceId: newNodeId,
                        sourceContent: { title, description: description },
                        targetIds: extraPaperIds,
                        edgeType: "cites"
                    })
                }).then(r => r.json()).then(d => {
                    const setGraphDelta = useUiStore.getState().setGraphDelta;
                    if (d.graphDelta) setGraphDelta(d.graphDelta);
                }).catch(console.error);
            }
        } catch (error) {
            console.error("Failed to revise from critique", error);
            alert("Revision failed: " + error);
        } finally {
            setIsRefreshing(false);
        }
    };

    const hasDescription = editor ? editor.getText().length > 0 : false;
    const hasTextSelected = Boolean(localSelectedText && localSelectedText.trim() !== '');

    const descendantsCount = useMemo(() => {
        if (data.isExpanded) return 0; // Don't compute/show if expanded

        let count = 0;
        const queue = [id];
        const visited = new Set<string>([id]);

        const childrenMap = new Map<string, string[]>();
        edges.forEach(edge => {
            if (!childrenMap.has(edge.source)) childrenMap.set(edge.source, []);
            childrenMap.get(edge.source)!.push(edge.target);
        });

        while (queue.length > 0) {
            const currentId = queue.shift()!;
            const children = childrenMap.get(currentId) || [];
            children.forEach(childId => {
                if (!visited.has(childId)) {
                    visited.add(childId);
                    queue.push(childId);
                    count++;
                }
            });
        }
        return count;
    }, [data.isExpanded, id, edges]);

    return (
        <div
            className={`idea-node tp-node ${selected ? 'selected' : ''}`}
            style={{ backgroundColor: data.backgroundColor }}
        >
            <NodeResizer
                isVisible={selected}
                minWidth={200}
                minHeight={80}
            />

            {data.scaffoldType && data.scaffoldType !== 'memo' && (
                <div className={`scaffold-badge type-${data.scaffoldType}`}>
                    <Wand2 size={12} />
                    <span>{data.scaffoldType.replace(/-/g, ' ')}</span>
                </div>
            )}

            <NodeToolbar
                isVisible={(selected || (hasTextSelected && data.scaffoldType !== 'critique')) && data.scaffoldType !== 'memo'}
                position={Position.Top}
                className="custom-node-toolbar"
            >
                <div className="toolbar-container">
                    {data.scaffoldType === 'critique' ? (
                        <div className="toolbar-group critique-toolbar">
                            <button onClick={handleReviseFromCritique} disabled={isRefreshing}>
                                <RefreshCw size={14} className={isRefreshing ? 'spin' : ''} />
                                {isRefreshing ? 'Revising...' : 'Apply Critique & Revise'}
                            </button>
                        </div>
                    ) : (
                        <>
                            {hasTextSelected ? (
                                <div className="toolbar-group text-toolbar">
                                    <span className="toolbar-label">Text:</span>
                                    <button onClick={() => openModal('distill', id, localSelectedText)} title="Distill"><Wand2 size={14} /> Distill</button>
                                    <button onClick={() => openModal('elevate', id, localSelectedText)} title="Elevate"><ArrowUpCircle size={14} /> Elevate</button>
                                    <button onClick={() => openModal('revise', id, localSelectedText)} title="Revise"><Edit3 size={14} /> Revise</button>
                                </div>
                            ) : (
                                <div className="toolbar-group node-toolbar-inner">
                                    <span className="toolbar-label">Idea:</span>
                                    <button onClick={() => openModal('elaborate', id)} title="Elaborate"><PlusCircle size={14} /> Elaborate</button>
                                    <button onClick={() => openModal('reframe', id)} title="Reframe"><GitMerge size={14} /> Reframe</button>
                                    <button disabled={!hasDescription} onClick={() => openModal('critique', id)} title="Critique (requires description)"><CheckSquare size={14} /> Critique</button>
                                    <button disabled={!hasDescription} onClick={() => openModal('associate', id)} title="Associate (requires description)"><LinkIcon size={14} /> Associate</button>
                                    <button disabled={!hasDescription} onClick={() => openModal('think-outside-the-box', id)} title="Think Outside the Box (requires description)"><Lightbulb size={14} /> Outside Box</button>
                                </div>
                            )}
                        </>
                    )}
                </div>
            </NodeToolbar>

            <Handle type="target" position={Position.Top} className="handle-target" />

            <div className="node-content tiptap-container nodrag">
                <EditorContent editor={editor} />
                {!editor?.getText() && !editor?.isFocused && (
                    <div className="tiptap-placeholder" onClick={() => editor?.chain().focus().run()}>Start typing...</div>
                )}
            </div>

            <div className={`node-footer ${data.scaffoldType === 'critique' ? 'critique-footer' : ''}`} onClick={onDotClick} title="Minimize/Expand iterations">
                <div className="footer-left">
                    {data.scaffoldType === 'critique' && data.critiquePayload && (
                        <button
                            className="critique-refresh-btn"
                            onClick={handleRefreshCritique}
                            disabled={isRefreshing}
                            title="Refresh Critique from Source"
                        >
                            <RefreshCw size={12} className={isRefreshing ? 'spin' : ''} />
                            {isRefreshing ? 'Refreshing...' : 'Refresh'}
                        </button>
                    )}
                </div>
                <div className="footer-right">
                    {descendantsCount > 0 ? (
                        <div className="minimized-indicator">{descendantsCount}</div>
                    ) : (
                        <div className={`expansion-dot ${data.isExpanded ? 'expanded' : 'collapsed'}`} />
                    )}
                </div>
            </div>

            <Handle type="source" position={Position.Bottom} className="handle-source" />
        </div>
    );
}
