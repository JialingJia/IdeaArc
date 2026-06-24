import { Extension } from '@tiptap/core';

export const ScaffoldAttributeExtension = Extension.create({
    name: 'scaffoldAttribute',
    // Run our Enter handler before list/blockquote handlers so we can claim
    // splits of top-level scaffold paragraphs; we defer (return false) otherwise.
    priority: 1000,

    addKeyboardShortcuts() {
        return {
            Enter: () => {
                const { state } = this.editor;
                const { selection } = state;
                const { $from, empty } = selection;
                // Only intervene for a collapsed caret inside a top-level
                // (depth 1) scaffold paragraph/heading. Lists/blockquotes are
                // deeper and keep their own Enter behavior.
                if (!empty || $from.depth !== 1) return false;
                const node = $from.parent;
                if (node.type.name !== 'paragraph' && node.type.name !== 'heading') return false;
                if (!node.attrs.scaffoldId && !node.attrs.scaffoldType) return false;

                const atStart = $from.parentOffset === 0;
                return this.editor
                    .chain()
                    .splitBlock()
                    .command(({ tr, dispatch }) => {
                        if (!dispatch) return true;
                        // After the split, clear scaffold provenance from the
                        // newly created block: the empty block *before* the
                        // caret when splitting at the start, otherwise the
                        // block the caret now sits in.
                        const boundary = tr.selection.$from.before();
                        let pos = boundary;
                        if (atStart) {
                            const prev = tr.doc.resolve(boundary).nodeBefore;
                            if (!prev) return true;
                            pos = boundary - prev.nodeSize;
                        }
                        const target = tr.doc.nodeAt(pos);
                        if (target) {
                            tr.setNodeMarkup(pos, undefined, {
                                ...target.attrs,
                                scaffoldType: null,
                                scaffoldId: null,
                            });
                        }
                        return true;
                    })
                    .run();
            },
        };
    },

    addGlobalAttributes() {
        return [
            {
                types: ['paragraph', 'heading'],
                attributes: {
                    scaffoldType: {
                        default: null,
                        // Splitting a scaffold block (Enter) must NOT carry provenance
                        // to the new manual paragraph — absence of badge = manual.
                        keepOnSplit: false,
                        parseHTML: (el: HTMLElement) => el.getAttribute('data-scaffold-type'),
                        renderHTML: (attrs: Record<string, any>) =>
                            attrs.scaffoldType ? { 'data-scaffold-type': attrs.scaffoldType } : {},
                    },
                    scaffoldId: {
                        default: null,
                        keepOnSplit: false,
                        parseHTML: (el: HTMLElement) => el.getAttribute('data-scaffold-id'),
                        renderHTML: (attrs: Record<string, any>) =>
                            attrs.scaffoldId ? { 'data-scaffold-id': attrs.scaffoldId } : {},
                    },
                    // Marks a block as the superseded *original* that a scaffold
                    // output replaced in place. Value = the replacing output's
                    // scaffoldId, so the fold plugin can collapse it under that
                    // output heading and Suggest can exclude it from its scan.
                    superseded: {
                        default: null,
                        keepOnSplit: false,
                        parseHTML: (el: HTMLElement) => el.getAttribute('data-superseded'),
                        renderHTML: (attrs: Record<string, any>) =>
                            attrs.superseded ? { 'data-superseded': attrs.superseded } : {},
                    },
                },
            },
        ];
    },
});
