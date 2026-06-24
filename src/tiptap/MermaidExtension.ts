import { Node, mergeAttributes } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { MermaidView } from './MermaidView';

/**
 * Block node holding a Mermaid diagram. The diagram source lives in a single
 * `source` attribute (not editable text), so the node round-trips through HTML
 * persistence as `<div data-type="mermaid" data-source="…">` and `visibleText()`
 * — which reads textContent — never picks up raw mermaid syntax.
 *
 * markdownToHtml() emits the matching `<div data-type="mermaid">` markup when it
 * encounters a ```mermaid fenced code block; see src/utils.ts.
 */
export const MermaidExtension = Node.create({
    name: 'mermaid',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: false,

    addAttributes() {
        return {
            source: {
                default: '',
                parseHTML: el => el.getAttribute('data-source') || '',
                renderHTML: attrs => ({ 'data-source': attrs.source }),
            },
            // Viewport height in px, set by dragging the resize handle. null = default.
            height: {
                default: null,
                parseHTML: el => {
                    const h = parseInt(el.getAttribute('data-height') || '', 10);
                    return Number.isFinite(h) ? h : null;
                },
                renderHTML: attrs => (attrs.height ? { 'data-height': attrs.height } : {}),
            },
        };
    },

    parseHTML() {
        return [{ tag: 'div[data-type="mermaid"]' }];
    },

    renderHTML({ HTMLAttributes }) {
        return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'mermaid' })];
    },

    addNodeView() {
        return ReactNodeViewRenderer(MermaidView);
    },
});
