import { useCallback } from 'react';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import { apiFetch } from '../services/api';
import { transformCitations, markdownToHtml, mergeReferences, filterCitedReferences, stripLegacyRefsBlocks, visibleText } from '../utils';
import type { FunctionType, Annotation, RefEntry } from '../types';
import { metricsForSets, INFER_PRESETS } from '../types';
import { useCustomInferStore } from '../store/useCustomInferStore';

// Returns just the output body. The collapsible title block is built by the
// in-place replace handler (it sits above the original, separate from the body).
function buildSectionHtml(_functionType: FunctionType, _selectedText: string, bodyHtml: string): string {
    return bodyHtml;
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
                    if (output) {
                        // Capture the generated plain-text result so downstream
                        // scaffolds (e.g. synthesize) can read this step's output.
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

    const resume = useCallback(() => {
        if (pauseResumeRef.resolve) {
            pauseResumeRef.resolve();
        }
    }, []);

    return { run, resume };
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

    const titleMatch = tab.content.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
    const itemTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled';
    // Background = only the VISIBLE editor content (collapsed/superseded originals
    // stripped) so each step sees the current document — including prior steps'
    // inserted outputs — as the single source of truth.
    const itemDesc = visibleText(tab.content);

    const config = annotation.config;
    const existingRefs = tab.references || [];

    if (step === 'distill') {
        const cfg = config as Extract<typeof config, { type: 'distill' }>;
        if (cfg.selectedConcepts.length === 0) return null;

        let bodyHtml = '';
        let refsStructured: RefEntry[] = [];
        let paperIds: string[] = [];

        if (cfg.appendExplanations) {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'distill',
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
        if (!cfg.selectedAnnotationIds || cfg.selectedAnnotationIds.length === 0) {
            console.warn('[pipeline] Synthesize: no source annotations selected for', annotation.id);
            return null;
        }

        const allAnnotations = useAnnotationStore.getState().annotations;
        const sourceAnnotations = cfg.selectedAnnotationIds
            .map(id => allAnnotations.find(a => a.id === id))
            .filter((a): a is NonNullable<typeof a> => Boolean(a))
            .map(a => ({
                functionType: a.functionType,
                selectedText: a.selectedText,
                output: a.output ?? '',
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

    if (step === 'infer') {
        const cfg = config as Extract<typeof config, { type: 'infer' }>;
        const selectedTypes = cfg.inferenceTypes || [];
        if (selectedTypes.length === 0) return null;

        let combinedHtml = '';
        let combinedPlainText = '';
        let allPaperIds: string[] = [];
        let runningRefs = [...existingRefs];

        const customLibrary = useCustomInferStore.getState().components;
        for (const inferenceType of selectedTypes) {
            // Resolve the component: preset (known label) or a user-defined custom one
            // from the local library whose label/description/grounding we forward so the
            // backend can label, optionally retrieve literature, and cite.
            const preset = INFER_PRESETS.find(p => p.id === inferenceType);
            const custom = customLibrary.find(c => c.id === inferenceType);
            if (!preset && !custom) continue;
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'infer',
                    selectedText: annotation.selectedText,
                    nodeContent: { title: itemTitle, description: itemDesc },
                    userInput: {
                        inferenceType,
                        direction: cfg.direction,
                        ...(custom ? {
                            customLabel: custom.label,
                            customDescription: custom.description,
                            grounded: custom.grounded,
                        } : {}),
                    },
                    context: { nodeId: activeTabId },
                }),
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output || {};
            const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
            runningRefs = mergeReferences(runningRefs, refsStructured);
            allPaperIds = [...allPaperIds, ...(data.payload?.paperIds || [])];

            const typeLabel = preset
                ? preset.label
                : (custom!.label.trim() || 'Custom Component');
            let html = transformCitations(markdownToHtml(output.description || ''), runningRefs);
            html = stripLegacyRefsBlocks(html);
            combinedHtml += `<h4>${typeLabel}</h4>${html}`;
            combinedPlainText += `${typeLabel}:\n${output.description || ''}\n\n`;
        }

        const sectionHtml = buildSectionHtml(step, annotation.selectedText, combinedHtml);
        editorStore.updateTabReferences(activeTabId, runningRefs);
        useUiStore.getState().setActiveReferences(runningRefs);
        const citedRefs = filterCitedReferences(combinedHtml, runningRefs);
        return { sectionHtml, plainText: combinedPlainText.trim(), paperIds: allPaperIds, refsStructured: citedRefs };
    }

    return null;
}
