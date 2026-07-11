import type { Editor } from '@tiptap/react';
import type { FunctionType } from './types';
import { apiFetch } from './services/api';
import { useEditorStore } from './store/useEditorStore';
import { useUiStore } from './store/useUiStore';
import { useAnnotationStore } from './store/useAnnotationStore';
import { mergeReferences } from './utils';

/** Apply an annotation mark to a range on the live editor. */
export function applyAnnotationMark(
    editor: Editor,
    from: number,
    to: number,
    annotationId: string,
    functionType: FunctionType,
) {
    editor.chain()
        .focus()
        .setTextSelection({ from, to })
        .setMark('annotation', { annotationId, functionType })
        .run();
}

interface PregenArgs {
    annotationId: string;
    functionType: FunctionType;
    selectedText: string;
    tabId: string;
    title: string;
    description: string;
}

/**
 * Pre-generate options for an annotation (decompose / frame initial call), link
 * any discovered papers, merge references, and — for decompose — fire the
 * theoretical-taxonomy detection. Shared by the floating menu and Apply All.
 */
export async function pregenerateAnnotation({
    annotationId,
    functionType,
    selectedText,
    tabId,
    title,
    description,
}: PregenArgs): Promise<void> {
    const { updateAnnotationOptions, updateAnnotationConfig } = useAnnotationStore.getState();
    const { setGraphDelta, setActiveReferences } = useUiStore.getState();

    const needsPreGen = ['decompose', 'frame'].includes(functionType);
    if (!needsPreGen) {
        updateAnnotationOptions(annotationId, null, 'ready');
        return;
    }

    updateAnnotationOptions(annotationId, null, 'loading');

    // Decompose Stage 1: extract the concepts to pick from. Domain and framework
    // breakdowns run on-demand inside DecomposeConfig once the user picks a concept.
    if (functionType === 'decompose') {
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'decompose',
                    selectedText,
                    nodeContent: { title, description },
                    userInput: { nodeId: tabId, subOperation: 'extract' },
                }),
            });
            const data = await res.json();
            const concepts: string[] = data.payload?.extractedConcepts || data.payload?.output || [];
            updateAnnotationConfig(annotationId, { extractedConcepts: concepts, activeConcept: '', selectedConcepts: [] } as any);
            updateAnnotationOptions(annotationId, {}, 'ready');
        } catch (err) {
            console.error('Pre-gen failed:', err);
            updateAnnotationOptions(annotationId, null, 'error');
        }
        return;
    }
    try {
        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: functionType,
                selectedText,
                nodeContent: { title, description },
                userInput: { nodeId: tabId },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);

        if (data.payload?.paperIds?.length > 0) {
            apiFetch('/api/graph/link-batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sourceId: tabId,
                    targetIds: data.payload.paperIds,
                    edgeType: 'cites',
                    sourceContent: { title, description },
                }),
            }).catch(() => {});
        }

        if (data.payload?.refsStructured?.length) {
            const store = useEditorStore.getState();
            const tab = store.tabs.find(t => t.id === tabId);
            const merged = mergeReferences(tab?.references || [], data.payload.refsStructured);
            store.updateTabReferences(tabId, merged);
            if (useEditorStore.getState().activeTabId === tabId) {
                setActiveReferences(merged);
            }
        }

        updateAnnotationOptions(annotationId, data.payload?.output, 'ready', data.payload?.refsStructured || []);
    } catch (err) {
        console.error('Pre-gen failed:', err);
        updateAnnotationOptions(annotationId, null, 'error');
    }
}
