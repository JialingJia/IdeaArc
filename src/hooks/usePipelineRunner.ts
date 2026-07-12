import { useCallback } from 'react';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import { apiFetch } from '../services/api';
import { transformCitations, markdownToHtml, mergeReferences, filterCitedReferences, stripLegacyRefsBlocks, visibleText } from '../utils';
import type { FunctionType, Annotation, RefEntry } from '../types';
import { metricsForSets } from '../types';
import { skillByKey } from '../skills';
import { logUserInput } from '../services/logger';

// Returns just the output body. The collapsible title block is built by the
// in-place replace handler (it sits above the original, separate from the body).
function buildSectionHtml(_functionType: FunctionType, _selectedText: string, bodyHtml: string): string {
    return bodyHtml;
}

/**
 * Commit one finished step: record its plain text (so a later synthesize can read
 * it), swap the annotated span for the generated section, and link any cited
 * papers into the knowledge graph. Shared by the batch `run` and the single-step
 * `runOne` so both produce identical side effects.
 */
function applyStepOutput(
    annotation: Annotation,
    activeTabId: string,
    output: StepOutput,
    setAnnotationOutput: (id: string, text: string) => void,
) {
    setAnnotationOutput(annotation.id, visibleText(output.sectionHtml));
    window.dispatchEvent(new CustomEvent('editor:replace-annotation', {
        detail: {
            nodeId: activeTabId,
            annotationId: annotation.id,
            content: output.sectionHtml,
            scaffoldType: annotation.functionType,
            refsStructured: output.refsStructured,
        },
    }));
    if (output.paperIds.length > 0) {
        apiFetch('/api/graph/link-batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sourceId: activeTabId,
                targetIds: output.paperIds,
                edgeType: 'cites',
                sourceContent: { title: '', description: '' },
            }),
        }).catch(() => {});
    }
}

export function usePipelineRunner(activeTabId: string | null) {
    const store = useAnnotationStore.getState;
    const setRunState = useAnnotationStore(s => s.setRunState);
    const setCurrentStep = useAnnotationStore(s => s.setCurrentStep);
    const setStepProgress = useAnnotationStore(s => s.setStepProgress);
    const setAnnotationOutput = useAnnotationStore(s => s.setAnnotationOutput);
    const pauseResumeRef = useAnnotationStore(s => s.pauseResumeRef);
    const setGraphDelta = useUiStore(s => s.setGraphDelta);

    const run = useCallback(async () => {
        if (!activeTabId) return;
        // Leave any passage-select mode before running.
        useUiStore.getState().setSynthSelectAnnotationId(null);
        // Don't reset stepProgress — only update runState so completed steps stay marked
        setCurrentStep(null);
        setRunState('running');

        try {
            // orderedSteps is now annotation IDs (one step per annotation)
            const orderedSteps = store().getOrderedStepsForTab(activeTabId);
            const breakpoints = store().breakpoints;

            for (const annotationId of orderedSteps) {
                // Skip steps that have already been completed
                if (store().stepProgress[annotationId] === 'done') continue;

                const annotation = store().annotations.find(a => a.id === annotationId);
                if (!annotation) continue;

                setCurrentStep(annotationId);
                setStepProgress(annotationId, 'running');

                try {
                    const output = await executeStep(
                        annotation.functionType, annotation, activeTabId, setGraphDelta
                    );
                    if (output) applyStepOutput(annotation, activeTabId, output, setAnnotationOutput);
                } catch (err) {
                    console.error(`Annotation ${annotationId} step failed:`, err);
                }

                setStepProgress(annotationId, 'done');

                // Breakpoint handling
                if (breakpoints.has(annotationId)) {
                    setCurrentStep(null);
                    setRunState('paused');
                    await new Promise<void>(resolve => {
                        pauseResumeRef.resolve = resolve;
                    });
                    pauseResumeRef.resolve = null;
                    setRunState('running');
                }
            }

            setCurrentStep(null);
            setRunState('done');
        } catch (err) {
            console.error('Pipeline execution error:', err);
            setCurrentStep(null);
            setRunState('error');
        }
    }, [activeTabId]);

    /**
     * Run a single annotation's scaffold — the editor's counterpart to the chat's
     * Send button, used by the Configure modal's Run button now that the Pipeline
     * tab (batch run / reorder / breakpoints) is hidden.
     */
    const runOne = useCallback(async (annotationId: string) => {
        if (!activeTabId) return;
        useUiStore.getState().setSynthSelectAnnotationId(null);
        const annotation = store().annotations.find(a => a.id === annotationId);
        if (!annotation) return;

        setCurrentStep(annotationId);
        setStepProgress(annotationId, 'running');
        setRunState('running');
        try {
            const output = await executeStep(
                annotation.functionType, annotation, activeTabId, setGraphDelta
            );
            if (output) applyStepOutput(annotation, activeTabId, output, setAnnotationOutput);
            setStepProgress(annotationId, 'done');
            setRunState('done');
        } catch (err) {
            console.error(`Annotation ${annotationId} step failed:`, err);
            setStepProgress(annotationId, 'error');
            setRunState('error');
        } finally {
            setCurrentStep(null);
        }
    }, [activeTabId]);

    const resume = useCallback(() => {
        if (pauseResumeRef.resolve) {
            pauseResumeRef.resolve();
        }
    }, []);

    return { run, runOne, resume };
}

interface StepOutput {
    sectionHtml: string;
    plainText: string;
    paperIds: string[];
    refsStructured: RefEntry[];
}

async function executeStep(
    step: FunctionType,
    annotation: Annotation,
    activeTabId: string,
    setGraphDelta: (d: any) => void,
): Promise<StepOutput | null> {
    const editorStore = useEditorStore.getState();
    const tab = editorStore.tabs.find(t => t.id === activeTabId);
    if (!tab) return null;

    // Study log: the editor's user_input — the highlighted passage, the chosen
    // scaffold, and its configuration — captured when the participant runs it.
    // The scaffold's rendered output is logged separately as an editor `output`
    // (addTrajectoryEvent → logOutputRender).
    logUserInput(activeTabId, tab.title, {
        annotation: annotation.selectedText,
        scaffold: step,
        scaffoldAction: annotation.config,
    });

    const titleMatch = tab.content.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
    const itemTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled';
    // Background = only the VISIBLE editor content (collapsed/superseded originals
    // stripped) so each step sees the current document — including prior steps'
    // inserted outputs — as the single source of truth.
    const itemDesc = visibleText(tab.content);

    const config = annotation.config;
    const existingRefs = tab.references || [];

    if (step === 'decompose') {
        const cfg = config as Extract<typeof config, { type: 'decompose' }>;
        if (cfg.selectedConcepts.length === 0) return null;

        let bodyHtml = '';
        let refsStructured: RefEntry[] = [];
        let paperIds: string[] = [];

        if (cfg.appendExplanations) {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'decompose',
                    selectedText: annotation.selectedText,
                    nodeContent: { title: itemTitle, description: itemDesc },
                    userInput: {
                        subOperation: 'finalize',
                        selectedConcepts: cfg.selectedConcepts,
                        appendExplanations: true,
                        nodeId: activeTabId,
                        theoreticalFrameworks: annotation.theoreticalFrameworks || {},
                    },
                }),
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const explanations = data.payload?.output?.explanations || {};
            refsStructured = data.payload?.refsStructured || [];
            paperIds = data.payload?.paperIds || [];
            const allRefs = mergeReferences(existingRefs, refsStructured);
            const resultText = cfg.selectedConcepts
                .map(t => (explanations[t] ? `**${t}**: ${explanations[t]}` : t))
                .join('\n\n');
            let html = transformCitations(markdownToHtml(resultText), allRefs);
            html = stripLegacyRefsBlocks(html);
            bodyHtml = html;
            refsStructured = filterCitedReferences(html, allRefs);
        } else {
            bodyHtml = `<p>${cfg.selectedConcepts.join(', ')}</p>`;
        }

        const sectionHtml = buildSectionHtml(step, annotation.selectedText, bodyHtml);
        const allRefs = mergeReferences(existingRefs, refsStructured);
        editorStore.updateTabReferences(activeTabId, allRefs);
        useUiStore.getState().setActiveReferences(allRefs);
        return { sectionHtml, plainText: cfg.selectedConcepts.join(', '), paperIds, refsStructured };
    }

    if (step === 'elaborate') {
        const cfg = config as Extract<typeof config, { type: 'elaborate' }>;

        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'elaborate',
                nodeContent: { title: itemTitle, description: itemDesc },
                userInput: {
                    articleIds: cfg.paperIds,
                    motivation: cfg.motivation,
                    selectedText: annotation.selectedText,
                },
                context: { nodeId: activeTabId },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output || {};
        const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
        const allRefs = mergeReferences(existingRefs, refsStructured);

        const structuredSections = [
            { key: 'problem_statement', heading: 'Problem Statement' },
            { key: 'related_work', heading: 'Related Work' },
            { key: 'proposed_solution', heading: 'Proposed Solution' },
            { key: 'evaluation_plan', heading: 'Evaluation Plan' },
        ];
        // Render the description (and any structured sections) as markdown so
        // dynamic formatting — tables, lists, and ```mermaid diagrams — is
        // converted to HTML rather than shown as literal text. Mirrors infer.
        let builtHtml = markdownToHtml(output.description || '');
        structuredSections.forEach(s => {
            if (output[s.key]) builtHtml += `<h4>${s.heading}</h4>${markdownToHtml(output[s.key])}`;
        });
        let html = transformCitations(builtHtml, allRefs);
        html = stripLegacyRefsBlocks(html);
        const sectionHtml = buildSectionHtml(step, annotation.selectedText, html);
        editorStore.updateTabReferences(activeTabId, allRefs);
        useUiStore.getState().setActiveReferences(allRefs);
        const citedRefs = filterCitedReferences(html, allRefs);
        return { sectionHtml, plainText: output.description || '', paperIds: data.payload?.paperIds || [], refsStructured: citedRefs };
    }

    if (step === 'critique') {
        const cfg = config as Extract<typeof config, { type: 'critique' }>;
        const mode = cfg.mode ?? 'direct';
        // Direct mode: expand the chosen framework sets into deduped criteria.
        const criteria = mode === 'direct' ? metricsForSets(cfg.selectedSets || []) : [];
        if (mode === 'direct' && criteria.length === 0) return null;
        if (mode === 'freeform' && !(cfg.freeformPrompt || '').trim()) return null;

        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'critique',
                selectedText: annotation.selectedText,
                nodeContent: { title: itemTitle, description: itemDesc },
                userInput: mode === 'direct'
                    ? { mode, criteria }
                    : { mode, freeformPrompt: cfg.freeformPrompt, selectedText: annotation.selectedText },
                context: { nodeId: activeTabId },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output;
        const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
        const allRefs = mergeReferences(existingRefs, refsStructured);

        let outHtml = '';
        if (Array.isArray(output)) {
            outHtml = output.map((c: any, i: number) => {
                const critDef = criteria[i];
                const descHtml = critDef?.description ? `<p><em>${critDef.description}</em></p>` : '';
                // markdownToHtml so a critique's lists/tables/mermaid diagrams render.
                return `<h4>${c.criterion || 'Criterion'}</h4>${descHtml}${markdownToHtml(c.critique || '')}`;
            }).join('');
        } else {
            // Freeform critique returns a single { description } block (markdown).
            outHtml = markdownToHtml(output?.description || JSON.stringify(output));
        }
        let html = transformCitations(outHtml, allRefs);
        html = stripLegacyRefsBlocks(html);
        const sectionHtml = buildSectionHtml(step, annotation.selectedText, html);
        editorStore.updateTabReferences(activeTabId, allRefs);
        useUiStore.getState().setActiveReferences(allRefs);
        const citedRefs = filterCitedReferences(html, allRefs);
        return { sectionHtml, plainText: 'Critique complete', paperIds: data.payload?.paperIds || [], refsStructured: citedRefs };
    }

    if (step === 'frame') {
        const cfg = config as Extract<typeof config, { type: 'frame' }>;
        const options = annotation.options as Array<{ type: string; framing: string }> | null;
        if (!options || options.length === 0) return null;
        const selected = options[Math.min(cfg.selectedIndex, options.length - 1)];
        if (!selected) return null;

        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'frame-finalize',
                selectedText: annotation.selectedText,
                nodeContent: { title: itemTitle, description: itemDesc },
                context: {
                    selectedFraming: selected.framing,
                    framingType: selected.type,
                    refinement: cfg.refinement,
                    nodeId: activeTabId,
                },
                userInput: {},
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output || {};
        const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
        const allRefs = mergeReferences(existingRefs, refsStructured);

        // markdownToHtml so dynamic formatting — tables, lists, and mermaid
        // diagrams in the description — is converted rather than shown literally.
        let html = transformCitations(markdownToHtml(output.description || ''), allRefs);
        html = stripLegacyRefsBlocks(html);
        const sectionHtml = buildSectionHtml(step, annotation.selectedText, html);
        editorStore.updateTabReferences(activeTabId, allRefs);
        useUiStore.getState().setActiveReferences(allRefs);
        const citedRefs = filterCitedReferences(html, allRefs);
        return { sectionHtml, plainText: output.description || '', paperIds: data.payload?.paperIds || [], refsStructured: citedRefs };
    }

    if (step === 'synthesize') {
        const cfg = config as Extract<typeof config, { type: 'synthesize' }>;
        // Sources are the document passages the user selected on the surface
        // (cfg.sourceItems); each carries its own text snapshot.
        const items = (cfg.sourceItems || []).filter(it => it.text.trim());
        if (items.length === 0) {
            console.warn('[pipeline] Synthesize: no source passages selected for', annotation.id);
            return null;
        }

        const sourceAnnotations = items.map(it => ({
            functionType: 'passage',
            selectedText: it.text,
            output: it.text,
        }));

        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'synthesize',
                selectedText: annotation.selectedText,
                nodeContent: { title: itemTitle, description: itemDesc },
                userInput: {
                    sourceAnnotations,
                    direction: cfg.direction,
                },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output || {};

        const nameHeading = output.name ? `<p><strong>${output.name}</strong></p>` : '';
        // markdownToHtml so the description's tables/lists/mermaid diagrams render.
        let html = transformCitations(`${nameHeading}${markdownToHtml(output.description || '')}`, existingRefs);
        html = stripLegacyRefsBlocks(html);
        const sectionHtml = buildSectionHtml(step, annotation.selectedText, html);
        return { sectionHtml, plainText: `${output.name || ''}: ${output.description || ''}`, paperIds: [], refsStructured: [] };
    }

    // Associate & Think-Outside-the-Box — dialogue scaffolds run one-shot in the
    // editor: the backend node variant grounds a single cross-domain / provocative
    // development on the selected span (optionally steered by a `seed`).
    if (step === 'associate' || step === 'thinkOutsideBox') {
        const cfg = config as Extract<typeof config, { type: 'associate' | 'thinkOutsideBox' }>;
        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: skillByKey[step].editorBackendOp,
                selectedText: annotation.selectedText,
                nodeContent: { title: itemTitle, description: itemDesc },
                userInput: { seed: cfg.seed || '', selectedText: annotation.selectedText },
                context: { nodeId: activeTabId },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output || {};
        const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
        const allRefs = mergeReferences(existingRefs, refsStructured);
        const nameHeading = output.name ? `<p><strong>${output.name}</strong></p>` : '';
        let html = transformCitations(`${nameHeading}${markdownToHtml(output.description || '')}`, allRefs);
        html = stripLegacyRefsBlocks(html);
        const sectionHtml = buildSectionHtml(step, annotation.selectedText, html);
        editorStore.updateTabReferences(activeTabId, allRefs);
        useUiStore.getState().setActiveReferences(allRefs);
        const citedRefs = filterCitedReferences(html, allRefs);
        return { sectionHtml, plainText: `${output.name || ''}: ${output.description || ''}`, paperIds: data.payload?.paperIds || [], refsStructured: citedRefs };
    }

    return null;
}
