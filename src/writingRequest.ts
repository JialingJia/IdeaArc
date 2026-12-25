import { runAgentOperation } from './services/api';
import { useUiStore } from './store/useUiStore';
import type { RefEntry } from './types';
import { filterCitedReferences, markdownToHtml, mergeReferences, transformCitations, visibleText } from './utils';

interface WritingRequest {
    request: string;
    /** The passage the user highlighted, or '' for the whole document. */
    passage: string;
    /** The document before and after the place the text is for. */
    before: string;
    after: string;
    /** Papers the document already cites. */
    refs: RefEntry[];
    /** Where the papers it finds are filed in the knowledge graph. */
    nodeId: string;
    signal: AbortSignal;
    onStatus: (text: string) => void;
}

/** Have text written for the editor without a scaffold ("Ask AI" in the "/" menu). */
export async function runWritingRequest({ request, passage, before, after, refs, nodeId, signal, onStatus }: WritingRequest) {
    const data = await runAgentOperation({
        operation: 'write-request',
        userInput: {
            request, passage, before, after,
            knownRefs: refs.map(r => ({ paperId: r.paperId, authors: (r.authors || []).slice(0, 3), year: r.year, title: r.title })),
        },
        context: { nodeId },
    }, onStatus, signal);
    if (data.graphDelta) useUiStore.getState().setGraphDelta(data.graphDelta);
    const allRefs = mergeReferences(refs, data.payload?.refsStructured || []);
    const html = transformCitations(markdownToHtml(data.payload?.output || ''), allRefs);
    if (!visibleText(html)) throw new Error('The request returned no text');
    return { html, citedRefs: filterCitedReferences(html, allRefs) };
}
