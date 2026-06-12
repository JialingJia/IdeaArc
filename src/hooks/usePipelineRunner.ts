import { useCallback } from 'react';
import { useAnnotationStore } from '../store/useAnnotationStore';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import { apiFetch } from '../services/api';
import { transformCitations, markdownToHtml, mergeReferences, filterCitedReferences, stripLegacyRefsBlocks } from '../utils';
import type { FunctionType, Annotation, RefEntry } from '../types';

function buildSectionHtml(functionType: FunctionType, selectedText: string, bodyHtml: string): string {
    const label = functionType.charAt(0).toUpperCase() + functionType.slice(1);
    const snippet = selectedText.length > 40 ? selectedText.slice(0, 40) + '…' : selectedText;
    return `<hr><h3 data-scaffold-type="${functionType}">${label}: ${snippet}</h3>${bodyHtml}`;
}

function collectPriorOutputsText(stepOutputs: Record<string, string[]>): string {
    const parts: string[] = [];
    for (const [step, outputs] of Object.entries(stepOutputs)) {
        if (outputs.length > 0) {
            const label = step.charAt(0).toUpperCase() + step.slice(1);
            parts.push(`=== ${label} ===\n${outputs.join('\n\n')}`);
        }
    }
    return parts.join('\n\n');
}

export function usePipelineRunner(activeTabId: string | null) {
    const store = useAnnotationStore.getState;
    const setRunState = useAnnotationStore(s => s.setRunState);
    const setCurrentStep = useAnnotationStore(s => s.setCurrentStep);
    const setStepProgress = useAnnotationStore(s => s.setStepProgress);
    const pauseResumeRef = useAnnotationStore(s => s.pauseResumeRef);
    const setGraphDelta = useUiStore(s => s.setGraphDelta);

    const run = useCallback(async () => {
        if (!activeTabId) return;
        // Don't reset stepProgress — only update runState so completed steps stay marked
        setCurrentStep(null);
        setRunState('running');

        const stepOutputs: Record<string, string[]> = {};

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

                const priorOutputsText = collectPriorOutputsText(stepOutputs);
                stepOutputs[annotationId] = [];

                try {
                    const output = await executeStep(
                        annotation.functionType, annotation, activeTabId, priorOutputsText, setGraphDelta
                    );
                    if (output) {
                        stepOutputs[annotationId] = [output.plainText];
                        window.dispatchEvent(new CustomEvent('editor:append', {
                            detail: {
                                nodeId: activeTabId,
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
    priorOutputsText: string,
    setGraphDelta: (d: any) => void,
): Promise<StepOutput | null> {
    const editorStore = useEditorStore.getState();
    const tab = editorStore.tabs.find(t => t.id === activeTabId);
    if (!tab) return null;

    const titleMatch = tab.content.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
    const itemTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled';
    const itemDesc = tab.content;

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
                    priorStepOutputs: priorOutputsText,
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
        let builtHtml = `<p>${output.description || ''}</p>`;
        structuredSections.forEach(s => {
            if (output[s.key]) builtHtml += `<h4>${s.heading}</h4><p>${output[s.key]}</p>`;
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

        const res = await apiFetch('/api/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'critique',
                nodeContent: { title: itemTitle, description: itemDesc },
                userInput: {
                    criteria: cfg.criteria,
                    priorStepOutputs: priorOutputsText,
                },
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
                const critDef = cfg.criteria[i];
                const descHtml = critDef?.description ? `<p><em>${critDef.description}</em></p>` : '';
                return `<h4>${c.criterion || 'Criterion'}</h4>${descHtml}<p>${c.critique}</p>`;
            }).join('');
        } else {
            outHtml = `<p>${output?.description || JSON.stringify(output)}</p>`;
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
                userInput: { priorStepOutputs: priorOutputsText },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output || {};
        const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
        const allRefs = mergeReferences(existingRefs, refsStructured);

        let html = transformCitations(`<p>${output.description || ''}</p>`, allRefs);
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
                options: a.options,
                config: a.config,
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
                    priorStepOutputs: priorOutputsText,
                },
            }),
        });
        const data = await res.json();
        if (data.graphDelta) setGraphDelta(data.graphDelta);
        const output = data.payload?.output || {};

        const nameHeading = output.name ? `<p><strong>${output.name}</strong></p>` : '';
        let html = transformCitations(`${nameHeading}<p>${output.description || ''}</p>`, existingRefs);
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

        for (const inferenceType of selectedTypes) {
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
                        priorStepOutputs: priorOutputsText,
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

            const typeLabel = inferenceType
                .split('_').map((w: string) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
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
