import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

// Highlights the top-level blocks selected as Synthesize sources (editor surface).
// Implemented as ProseMirror node decorations so the highlight scrolls with the
// content and is not reverted by PM's DOM observer (which fights foreign classes
// added directly to editor-managed nodes). The set of selected passage texts is
// pushed in via a transaction meta from PassageSelectLayer.
export const synthPassageKey = new PluginKey<{ texts: Set<string> }>('synthPassage');

export const SynthPassageDecoration = Extension.create({
    name: 'synthPassageDecoration',
    addProseMirrorPlugins() {
        return [
            new Plugin<{ texts: Set<string> }>({
                key: synthPassageKey,
                state: {
                    init: () => ({ texts: new Set<string>() }),
                    apply(tr, value) {
                        const meta = tr.getMeta(synthPassageKey) as string[] | undefined;
                        if (meta) return { texts: new Set(meta) };
                        return value;
                    },
                },
                props: {
                    decorations(state) {
                        const pluginState = synthPassageKey.getState(state);
                        const texts = pluginState?.texts;
                        if (!texts || texts.size === 0) return DecorationSet.empty;
                        const decos: Decoration[] = [];
                        state.doc.forEach((node, offset) => {
                            const t = node.textBetween(0, node.content.size, '\n').trim();
                            if (t && texts.has(t)) {
                                decos.push(Decoration.node(offset, offset + node.nodeSize, { class: 'passage-selected' }));
                            }
                        });
                        return decos.length ? DecorationSet.create(state.doc, decos) : DecorationSet.empty;
                    },
                },
            }),
        ];
    },
});
