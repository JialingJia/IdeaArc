import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Suggestion } from '../types';
import { findTextRange } from './findTextRange';

export const suggestionKey = new PluginKey<Suggestion[]>('suggestionGhost');

/**
 * Renders ephemeral "ghost" decorations (dotted colored underlines) for
 * scaffolding suggestions. The suggestion list lives outside ProseMirror
 * (Zustand); DocumentEditor pushes it in via a setMeta(suggestionKey, list)
 * transaction. Positions are recomputed on every decoration pass so they
 * stay correct as the user edits.
 */
export const SuggestionGhostExtension = Extension.create({
    name: 'suggestionGhost',

    addProseMirrorPlugins() {
        return [
            new Plugin<Suggestion[]>({
                key: suggestionKey,

                state: {
                    init: () => [],
                    apply(tr, value) {
                        const meta = tr.getMeta(suggestionKey);
                        if (meta !== undefined) return meta as Suggestion[];
                        return value;
                    },
                },

                props: {
                    decorations(state) {
                        const suggestions = suggestionKey.getState(state) ?? [];
                        if (suggestions.length === 0) return DecorationSet.empty;

                        const decorations: Decoration[] = [];
                        for (const s of suggestions) {
                            const range = findTextRange(state.doc, s.selectedText);
                            if (!range) continue;
                            const isTop = s.priority === 1;
                            decorations.push(
                                Decoration.inline(range.from, range.to, {
                                    class: `suggestion-ghost suggestion-${s.functionType}${isTop ? ' suggestion-top' : ''}`,
                                    'data-suggestion-id': s.id,
                                    'data-priority': String(s.priority),
                                })
                            );
                        }
                        return DecorationSet.create(state.doc, decorations);
                    },
                },
            }),
        ];
    },
});
