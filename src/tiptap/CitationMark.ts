import { Mark, mergeAttributes } from '@tiptap/core';

/**
 * Inline `<cite class="inline-citation" data-paper-id="...">` mark.
 * Without this extension, Tiptap's default schema strips the `<cite>` tag,
 * dropping the clickable anchor and its data-paper-id entirely.
 */
export const CitationMark = Mark.create({
    name: 'citation',

    inclusive: false,

    addAttributes() {
        return {
            paperId: {
                default: null,
                parseHTML: (el: HTMLElement) => el.getAttribute('data-paper-id'),
                renderHTML: (attrs: Record<string, any>) =>
                    attrs.paperId ? { 'data-paper-id': attrs.paperId } : {},
            },
        };
    },

    parseHTML() {
        return [
            { tag: 'cite.inline-citation' },
            { tag: 'cite[data-paper-id]' },
        ];
    },

    renderHTML({ HTMLAttributes }) {
        return [
            'cite',
            mergeAttributes(
                { class: 'inline-citation', role: 'button', tabindex: '0' },
                HTMLAttributes
            ),
            0,
        ];
    },
});
