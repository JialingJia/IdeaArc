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
            // 'text' = inline author-date label (reads fluently); null/absent =
            // compact superscript number. Persisted so the style survives
            // Tiptap's parse → renderHTML round-trip.
            variant: {
                default: null,
                parseHTML: (el: HTMLElement) =>
                    el.getAttribute('data-variant') ||
                    (el.classList.contains('inline-citation--text') ? 'text' : null),
                renderHTML: (attrs: Record<string, any>) =>
                    attrs.variant ? { 'data-variant': attrs.variant } : {},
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
        const cls =
            HTMLAttributes['data-variant'] === 'text'
                ? 'inline-citation inline-citation--text'
                : 'inline-citation';
        return [
            'cite',
            mergeAttributes(
                { class: cls, role: 'button', tabindex: '0' },
                HTMLAttributes
            ),
            0,
        ];
    },
});
