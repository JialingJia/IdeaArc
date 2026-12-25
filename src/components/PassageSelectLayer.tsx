import { useEffect, useState } from 'react';
import type { Editor } from '@tiptap/react';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Check, Plus } from 'lucide-react';
import { synthPassageKey } from '../tiptap/SynthPassageDecoration';
import type { SynthSource } from '../types';

// Picking document passages for Synthesize: hovering a top-level block reveals a
// Select button that toggles it as a source. Selected passages are highlighted by a
// ProseMirror decoration (see SynthPassageDecoration); the button is anchored to the
// viewport and hidden on scroll so it never drifts from its block.
interface Props {
    editor: Editor;
    items: SynthSource[];
    onToggle: (source: SynthSource) => void;
}

/** Text of a block with its inner paragraphs on separate lines. */
export const blockText = (node: PMNode) => node.textBetween(0, node.content.size, '\n').trim();

export function PassageSelectLayer({ editor, items, onToggle }: Props) {
    const [hover, setHover] = useState<{ top: number; left: number; source: SynthSource } | null>(null);
    const itemsKey = items.map(i => i.id).join('\u0000');

    useEffect(() => {
        const show = (texts: string[]) => {
            if (editor.isDestroyed) return;
            editor.view.dispatch(editor.state.tr.setMeta(synthPassageKey, texts).setMeta('addToHistory', false));
        };
        show(items.map(i => i.text));
        return () => show([]);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor, itemsKey]);

    useEffect(() => {
        const dom = editor.view.dom as HTMLElement;
        const onMove = (e: MouseEvent) => {
            let block = e.target as HTMLElement | null;
            while (block && block.parentElement !== dom) block = block.parentElement;
            if (!block) return;
            let source: SynthSource | null = null;
            const scaffoldOf = (node: PMNode) => {
                const key = node.attrs.functionType || node.attrs.scaffoldType;
                return ['auto', 'ask'].includes(key) ? undefined : key || undefined; // no single scaffold wrote it
            };
            editor.state.doc.forEach((node, offset) => {
                if (editor.view.nodeDOM(offset) !== block) return;
                const text = blockText(node);
                // The text is the identity: positions shift when the document is edited.
                if (text) source = { id: text, text, functionType: scaffoldOf(node) };
            });
            if (!source) { setHover(null); return; }
            const rect = block.getBoundingClientRect();
            setHover({ top: rect.top, left: Math.min(rect.right + 8, window.innerWidth - 90), source });
        };
        const onScroll = () => setHover(null);
        dom.addEventListener('mousemove', onMove);
        window.addEventListener('scroll', onScroll, true);
        return () => {
            dom.removeEventListener('mousemove', onMove);
            window.removeEventListener('scroll', onScroll, true);
        };
    }, [editor]);

    if (!hover) return null;
    const selected = items.some(i => i.id === hover.source.id);
    return (
        <button
            type="button"
            className={`passage-select-btn${selected ? ' selected' : ''}`}
            style={{ top: hover.top, left: hover.left }}
            onMouseDown={e => e.preventDefault()}
            onClick={() => onToggle(hover.source)}
        >
            {selected ? <><Check size={12} /> Selected</> : <><Plus size={12} /> Select</>}
        </button>
    );
}
