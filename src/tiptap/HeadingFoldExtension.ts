import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const foldKey = new PluginKey<Set<number>>('headingFold');

/**
 * Adds fold/collapse toggling to H1/H2/H3 headings.
 * Clicking the arrow on the left side of a heading hides all
 * following content until the next heading of the same or higher level.
 * Fold state is ephemeral (not persisted in the document).
 */
export const HeadingFoldExtension = Extension.create({
    name: 'headingFold',

    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: foldKey,

                state: {
                    init: () => new Set<number>(),
                    apply(tr, collapsedSet) {
                        const meta = tr.getMeta(foldKey);
                        if (meta !== undefined) return meta as Set<number>;
                        // Remap positions when the document changes
                        if (!tr.docChanged) return collapsedSet;
                        const mapped = new Set<number>();
                        collapsedSet.forEach(pos => {
                            const newPos = tr.mapping.mapResult(pos);
                            if (!newPos.deleted) mapped.add(newPos.pos);
                        });
                        return mapped;
                    },
                },

                props: {
                    decorations(state) {
                        const collapsed = foldKey.getState(state) ?? new Set<number>();
                        const { doc } = state;
                        const decorations: Decoration[] = [];

                        // Collect all heading positions + levels in document order
                        const headings: { pos: number; level: number; size: number; scaffoldId: string | null }[] = [];
                        const withOriginal = new Set<string>();
                        doc.forEach((node, offset) => {
                            if (node.attrs?.superseded) withOriginal.add(node.attrs.superseded);
                            if (node.type.name === 'heading') {
                                headings.push({
                                    pos: offset,
                                    level: node.attrs.level as number,
                                    size: node.nodeSize,
                                    scaffoldId: (node.attrs.scaffoldId as string) || null,
                                });
                            }
                        });

                        const seenScaffold = new Set<string>();
                        headings.forEach(({ pos, size, scaffoldId }) => {
                            // Only scaffold output TITLES are collapsible — and only the
                            // first heading per scaffold (the title), never the output's
                            // own subsection headings or plain document headings.
                            // Without a collapsed original there is nothing to fold.
                            if (!scaffoldId || !withOriginal.has(scaffoldId) || seenScaffold.has(scaffoldId)) return;
                            seenScaffold.add(scaffoldId);

                            const isCollapsed = collapsed.has(pos);

                            // Decorate the title with a toggle class + data attr
                            decorations.push(
                                Decoration.node(pos, pos + size, {
                                    class: `heading-fold-toggle${isCollapsed ? ' is-collapsed' : ''}`,
                                    'data-fold-pos': String(pos),
                                })
                            );

                            if (!isCollapsed) return;

                            // Collapse the annotated-text reference (data-superseded
                            // === this scaffoldId) under the title, keeping the output
                            // body visible. Both replace and additive share this shape.
                            let cursor = pos + size;
                            while (cursor < doc.content.size) {
                                const node = doc.nodeAt(cursor);
                                if (!node) break;
                                const isOutput = node.attrs?.scaffoldId === scaffoldId && !node.attrs?.superseded;
                                const isOriginal = node.attrs?.superseded === scaffoldId;
                                if (!isOutput && !isOriginal) break;
                                if (isOriginal) {
                                    decorations.push(
                                        Decoration.node(cursor, cursor + node.nodeSize, {
                                            style: 'display:none; pointer-events:none;',
                                        })
                                    );
                                }
                                cursor += node.nodeSize;
                            }
                        });

                        return DecorationSet.create(doc, decorations);
                    },

                    handleDOMEvents: {
                        click(view, event) {
                            const target = event.target as HTMLElement;
                            const heading = target.closest('[data-fold-pos]') as HTMLElement | null;
                            if (!heading) return false;

                            // Only trigger click within the toggle zone (left 28px)
                            const rect = heading.getBoundingClientRect();
                            if (event.clientX > rect.left + 28) return false;

                            const pos = parseInt(heading.getAttribute('data-fold-pos') || '-1', 10);
                            if (pos < 0) return false;

                            const current = new Set(foldKey.getState(view.state) ?? []);
                            if (current.has(pos)) current.delete(pos);
                            else current.add(pos);

                            view.dispatch(view.state.tr.setMeta(foldKey, current));
                            event.preventDefault();
                            return true;
                        },
                    },
                },
            }),
        ];
    },
});
