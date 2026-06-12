import { Mark, mergeAttributes } from '@tiptap/core';

export const AnnotationMark = Mark.create({
    name: 'annotation',

    inclusive: false,

    // Allow multiple annotation marks on the same span (different function types)
    excludes: '',

    addAttributes() {
        return {
            annotationId: {
                default: null,
                parseHTML: (el: HTMLElement) => el.getAttribute('data-annotation-id'),
                renderHTML: (attrs: Record<string, any>) =>
                    attrs.annotationId ? { 'data-annotation-id': attrs.annotationId } : {},
            },
            functionType: {
                default: null,
                parseHTML: (el: HTMLElement) => el.getAttribute('data-function-type'),
                renderHTML: (attrs: Record<string, any>) =>
                    attrs.functionType ? { 'data-function-type': attrs.functionType } : {},
            },
        };
    },

    parseHTML() {
        return [{ tag: 'span[data-annotation-id]' }];
    },

    renderHTML({ HTMLAttributes }) {
        const ft = HTMLAttributes['data-function-type'] || '';
        return [
            'span',
            mergeAttributes(
                { class: `annotation-mark annotation-${ft}`, role: 'button', tabindex: '0' },
                HTMLAttributes
            ),
            0,
        ];
    },
});
