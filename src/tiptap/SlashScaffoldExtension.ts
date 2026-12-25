import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export interface SlashScaffoldState {
    /** Start of the empty line the composer replaces. */
    pos: number;
    /** Element the composer is rendered into (a React portal). */
    container: HTMLElement;
    /** The passage the scaffold is pointed at, highlighted in the document. */
    target: { from: number; to: number } | null;
}

export const slashScaffoldKey = new PluginKey<SlashScaffoldState | null>('slashScaffold');

/** Start of the empty line the cursor is on, where "/" opens the composer; null anywhere else. */
const emptyLineAt = ({ selection: { $from, empty } }: EditorState): number | null =>
    empty && $from.depth === 1 && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0
        ? $from.before() : null;

/**
 * "/" on an empty line opens the scaffold composer in place of that line. The
 * composer is a widget decoration, so it sits in the text flow and moves with the
 * document without being part of it. Everything else (state, running, results)
 * lives in EditorScaffoldLayer, which sets this plugin's state via transaction meta.
 */
export const SlashScaffoldExtension = Extension.create<{ onSlash: (pos: number) => boolean }>({
    name: 'slashScaffold',

    addOptions() {
        // Returns false to let "/" be typed as ordinary text.
        return { onSlash: () => false };
    },

    addProseMirrorPlugins() {
        const { onSlash } = this.options;
        return [
            new Plugin<SlashScaffoldState | null>({
                key: slashScaffoldKey,
                state: {
                    init: () => null,
                    apply(tr, value) {
                        const meta = tr.getMeta(slashScaffoldKey) as SlashScaffoldState | null | undefined;
                        if (meta !== undefined) return meta;
                        if (!value || !tr.docChanged) return value;
                        const pos = tr.mapping.mapResult(value.pos, 1);
                        // The line itself is gone (e.g. the document was replaced).
                        if (pos.deletedAfter) return null;
                        const from = value.target ? tr.mapping.map(value.target.from, 1) : 0;
                        const to = value.target ? tr.mapping.map(value.target.to, -1) : 0;
                        return { ...value, pos: pos.pos, target: to > from ? { from, to } : null };
                    },
                },
                props: {
                    handleKeyDown(view, event) {
                        if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return false;
                        const pos = emptyLineAt(view.state);
                        return pos !== null && onSlash(pos);
                    },
                    decorations(state) {
                        const value = slashScaffoldKey.getState(state);
                        if (!value) {
                            // The hint's text and when it shows are in the CSS (.slash-hint).
                            const pos = emptyLineAt(state);
                            return pos === null ? DecorationSet.empty
                                : DecorationSet.create(state.doc, [Decoration.node(pos, pos + 2, { class: 'slash-hint' })]);
                        }
                        const line = state.doc.nodeAt(value.pos);
                        if (!line) return DecorationSet.empty;
                        const end = value.pos + line.nodeSize;
                        const decos = [
                            Decoration.node(value.pos, end, { class: 'slash-anchor-line' }),
                            Decoration.widget(end, () => value.container, {
                                side: -1, key: 'slash-scaffold', ignoreSelection: true, stopEvent: () => true,
                            }),
                        ];
                        if (value.target) decos.push(Decoration.inline(value.target.from, value.target.to, { class: 'slash-target' }));
                        return DecorationSet.create(state.doc, decos);
                    },
                },
            }),
        ];
    },
});
