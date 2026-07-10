import { useEffect, useState, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import type { Editor } from '@tiptap/react';
import type { FunctionType } from '../types';
import { FUNCTION_DESCRIPTIONS } from '../types';
import { SKILLS } from '../skills';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { useEditorStore } from '../store/useEditorStore';
import { applyAnnotationMark, pregenerateAnnotation } from '../annotationActions';

// Ordered by the diverge → converge arc (see src/skills.ts): divergent scaffolds
// that expand the idea space, then convergent scaffolds that narrow it.
const FUNCTIONS: { type: FunctionType; label: string; color: string; group: string }[] =
    SKILLS.map(s => ({ type: s.key, label: s.label, color: s.color, group: s.group }));

interface Props {
    editor: Editor;
    activeTabId: string | null;
}

export function FloatingAnnotationMenu({ editor, activeTabId }: Props) {
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
    const [selectionRange, setSelectionRange] = useState<{ from: number; to: number; text: string } | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const addAnnotation = useAnnotationStore(state => state.addAnnotation);
    const setActiveAnnotationId = useAnnotationStore(state => state.setActiveAnnotationId);

    const [appliedTypes, setAppliedTypes] = useState<Set<FunctionType>>(new Set());

    useEffect(() => {
        if (!editor) return;

        const onSelectionUpdate = () => {
            const { from, to } = editor.state.selection;
            if (from === to) {
                setPosition(null);
                setSelectionRange(null);
                setAppliedTypes(new Set());
                return;
            }
            const text = editor.state.doc.textBetween(from, to, '\n').trim();
            if (!text) {
                setPosition(null);
                setSelectionRange(null);
                setAppliedTypes(new Set());
                return;
            }

            // Collect which function types are already applied in the selection range
            const found = new Set<FunctionType>();
            editor.state.doc.nodesBetween(from, to, (node) => {
                node.marks.forEach(mark => {
                    if (mark.type.name === 'annotation' && mark.attrs.functionType) {
                        found.add(mark.attrs.functionType as FunctionType);
                    }
                });
            });

            // Hide menu only if ALL function types are already applied
            if (found.size === FUNCTIONS.length) {
                setPosition(null);
                setSelectionRange(null);
                setAppliedTypes(new Set());
                return;
            }

            const sel = window.getSelection();
            if (!sel || sel.rangeCount === 0) {
                setPosition(null);
                return;
            }
            const range = sel.getRangeAt(0);
            const rect = range.getBoundingClientRect();
            if (!rect.width && !rect.height) {
                setPosition(null);
                return;
            }

            setAppliedTypes(found);
            setPosition({ top: rect.top - 44, left: rect.left + rect.width / 2 });
            setSelectionRange({ from, to, text });
        };

        editor.on('selectionUpdate', onSelectionUpdate);
        return () => { editor.off('selectionUpdate', onSelectionUpdate); };
    }, [editor]);

    // Hide on click outside
    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                setPosition(null);
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, []);

    const handleFunctionClick = async (functionType: FunctionType) => {
        if (!selectionRange || !activeTabId) return;
        const { from, to, text } = selectionRange;

        const annotationId = uuidv4();

        // Apply mark to editor
        applyAnnotationMark(editor, from, to, annotationId, functionType);

        // Create annotation record in store
        addAnnotation({
            id: annotationId,
            tabId: activeTabId,
            functionType,
            selectedText: text,
            loadingState: 'idle',
            options: null,
        });

        setActiveAnnotationId(annotationId);
        setPosition(null);

        const tabs = useEditorStore.getState().tabs;
        const activeTab = tabs.find(t => t.id === activeTabId);
        const titleMatch = (activeTab?.content || '').match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
        const itemTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled';
        const itemDesc = activeTab?.content || '';

        await pregenerateAnnotation({
            annotationId,
            functionType,
            selectedText: text,
            tabId: activeTabId,
            title: itemTitle,
            description: itemDesc,
        });
    };

    if (!position) return null;

    return (
        <div
            ref={menuRef}
            className="floating-annotation-menu"
            style={{ top: position.top, left: position.left, transform: 'translateX(-50%)' }}
        >
            {FUNCTIONS.map((fn, i) => {
                const isApplied = appliedTypes.has(fn.type);
                // Divider between the divergent and convergent groups.
                const showDivider = i > 0 && FUNCTIONS[i - 1].group !== fn.group;
                return (
                    <span key={fn.type} style={{ display: 'contents' }}>
                        {showDivider && <span className="annotation-fn-divider" aria-hidden />}
                        <button
                            className={`annotation-fn-btn${isApplied ? ' applied' : ''}`}
                            style={{ '--fn-color': fn.color } as React.CSSProperties}
                            disabled={isApplied}
                            title={isApplied ? `${fn.label} already applied` : `${fn.label} — ${FUNCTION_DESCRIPTIONS[fn.type]}`}
                            onMouseDown={(e) => {
                                e.preventDefault(); // prevent selection loss
                                if (!isApplied) handleFunctionClick(fn.type);
                            }}
                        >
                            {fn.label}
                        </button>
                    </span>
                );
            })}
        </div>
    );
}
