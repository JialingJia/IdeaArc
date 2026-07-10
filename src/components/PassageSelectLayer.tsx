import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { Check, Plus } from 'lucide-react';
import { useUiStore } from '../store/useUiStore';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { synthPassageKey } from '../tiptap/SynthPassageDecoration';
import type { SynthSource } from '../types';

// Passage-select interaction for Synthesize (editor surface). When a synthesize
// annotation has turned on "Select sources" (useUiStore.synthSelectAnnotationId),
// hovering a top-level block/paragraph reveals a Select button that toggles that
// passage into the annotation's config.sourceItems. The selected passages are
// highlighted via a ProseMirror decoration (see SynthPassageDecoration) so the
// highlight scrolls with the content; the hover button is viewport-anchored
// (position: fixed) and hidden on scroll to stay aligned with the text.
interface Props { editor: Editor | null }

export function PassageSelectLayer({ editor }: Props) {
    const targetId = useUiStore(s => s.synthSelectAnnotationId);
    const annotations = useAnnotationStore(s => s.annotations);
    const updateAnnotationConfig = useAnnotationStore(s => s.updateAnnotationConfig);
    // Viewport-anchored button position (position: fixed).
    const [hover, setHover] = useState<{ top: number; left: number; passageId: string; text: string } | null>(null);

    const target = annotations.find(a => a.id === targetId);
    const items: SynthSource[] = target ? (((target.config as any).sourceItems || []) as SynthSource[]) : [];
    const itemsKey = items.map(i => i.text).join('');

    // Push the selected passage texts into the decoration plugin whenever the
    // selection (or target) changes; clear them when leaving select mode.
    useEffect(() => {
        if (!editor || editor.isDestroyed) return;
        const texts = targetId ? items.map(i => i.text) : [];
        const tr = editor.state.tr.setMeta(synthPassageKey, texts);
        tr.setMeta('addToHistory', false);
        editor.view.dispatch(tr);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor, targetId, itemsKey]);

    // Track the top-level block under the pointer and anchor the button to it
    // (viewport coordinates). Hide the button on scroll so it never lingers
    // misaligned; it reappears on the next mousemove.
    useEffect(() => {
        if (!editor || editor.isDestroyed || !targetId) { setHover(null); return; }
        const dom = editor.view.dom as HTMLElement;
        const onMove = (e: MouseEvent) => {
            let block = e.target as HTMLElement | null;
            while (block && block.parentElement !== dom) block = block.parentElement;
            if (!block || block.parentElement !== dom) return;
            const text = (block.textContent || '').trim();
            if (!text) { setHover(null); return; }
            let pos: number;
            try { pos = editor.view.posAtDOM(block, 0); } catch { return; }
            const rect = block.getBoundingClientRect();
            setHover({ top: rect.top, left: rect.right + 8, passageId: `pos-${pos}`, text });
        };
        const onScroll = () => setHover(null);
        dom.addEventListener('mousemove', onMove);
        window.addEventListener('scroll', onScroll, true);
        return () => {
            dom.removeEventListener('mousemove', onMove);
            window.removeEventListener('scroll', onScroll, true);
        };
    }, [editor, targetId]);

    if (!editor || editor.isDestroyed || !targetId || !target || !hover) return null;

    const selected = items.some(i => i.id === hover.passageId);
    const toggle = () => {
        const next = selected
            ? items.filter(i => i.id !== hover.passageId)
            : [...items, { id: hover.passageId, text: hover.text }];
        updateAnnotationConfig(targetId, { sourceItems: next } as any);
    };

    return (
        <button
            className={`passage-select-btn${selected ? ' selected' : ''}`}
            style={{ top: hover.top, left: hover.left }}
            onClick={toggle}
        >
            {selected ? <><Check size={12} /> Selected</> : <><Plus size={12} /> Select</>}
        </button>
    );
}
