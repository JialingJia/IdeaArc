import type { FunctionType, AnnotationConfig, RefEntry, SynthSource } from './types';
import { metricsForSets, CRITIQUE_FRAMEWORKS } from './types';
import { skillByKey } from './skills';
import { mergeReferences, transformCitations, markdownToHtml, stripLegacyRefsBlocks, filterCitedReferences } from './utils';

// ---------------------------------------------------------------------------
// What a scaffold sends to the backend and how its answer is rendered. Shared by
// every surface that runs scaffolds (chat and editor); no React state in here.
// ---------------------------------------------------------------------------

export const FRAME_TYPE_LABELS: Record<string, string> = {
    gap: 'Gap', tension: 'Tension', anomaly: 'Anomaly', design: 'Design Problem',
};

// Summarize what the user selected on a scaffold's options — or the direct text
// they typed/edited into them — for the two-part message bubble
// ([scaffold] [selection]). Reads the same config fields the composer writes to,
// so a picked suggestion card and a hand-written steer both surface here.
export function scaffoldSelection(key: FunctionType, cfg: any, frameOptions: any[] = []): string {
    const t = (s?: string) => (s ?? '').trim();
    switch (key) {
        case 'associate':
        case 'thinkOutsideBox':
            return t(cfg.seed);
        case 'frame': {
            const framing = t(cfg.refinement);
            if (!framing) return '';
            const match = frameOptions.find((o: any) => t(o.framing) === framing);
            const type = match ? (FRAME_TYPE_LABELS[match.type] || match.type) : '';
            return type ? `${type}: ${framing}` : framing;
        }
        case 'critique': {
            const focus = t(cfg.freeformPrompt);
            if (focus) return focus;
            return (cfg.selectedSets || [])
                .map((id: string) => CRITIQUE_FRAMEWORKS.find(f => f.id === id)?.name)
                .filter(Boolean)
                .join(', ');
        }
        case 'elaborate': {
            const parts: string[] = [];
            const m = t(cfg.motivation); if (m) parts.push(m);
            const n = (cfg.paperIds || []).length; if (n) parts.push(`${n} paper${n > 1 ? 's' : ''}`);
            return parts.join(' · ');
        }
        case 'synthesize': {
            const parts: string[] = [];
            const d = t(cfg.direction); if (d) parts.push(d);
            const n = (cfg.sourceItems || []).length; if (n) parts.push(`${n} source${n > 1 ? 's' : ''}`);
            return parts.join(' · ');
        }
        case 'decompose':
            return (cfg.selectedConcepts || []).join(', ');
        default:
            return '';
    }
}

// Default config for a freshly-armed skill (the chat and the editor
// start scaffolds from the same state).
export function defaultSkillConfig(type: FunctionType): AnnotationConfig {
    switch (type) {
        case 'frame':           return { type: 'frame', selectedIndex: -1, selectedFraming: '', framingSource: 'none', refinement: '' };
        case 'associate':       return { type: 'associate', seed: '', seedSource: 'none', adoptedSeed: '' };
        case 'thinkOutsideBox': return { type: 'thinkOutsideBox', seed: '', seedSource: 'none', adoptedSeed: '' };
        case 'elaborate':       return { type: 'elaborate', motivation: '', paperIds: [], paperObjects: [], searchQueries: [], paperQueries: {} };
        case 'decompose':       return { type: 'decompose', selectedConcepts: [], appendExplanations: true };
        case 'critique':        return { type: 'critique', mode: 'direct', selectedSets: [], freeformPrompt: '' };
        case 'synthesize':      return { type: 'synthesize', selectedAnnotationIds: [], direction: '', sourceItems: [] };
    }
}

/** What a scaffold is grounded on. `description` is background only (the recent
    conversation, or the whole document); `focus` is the actual subject (a targeted
    message, or a passage), empty when there is none. */
export interface ScaffoldContext { title: string; description: string; focus: string }

export interface ScaffoldRequestInput {
    key: FunctionType;
    cfg: any;
    tabId: string | null;
    context: ScaffoldContext;
    /** Free text typed outside the scaffold's own field (chat input). */
    typed?: string;
    frameOptions?: any[];
    theories?: Record<string, string[]>;
    knownRefs?: RefEntry[];
}

/** Build the /api/agent request for one scaffold run, or null when the scaffold's
    required step (a framing, concepts, sources) hasn't been completed.
    Never falls back to the whole description as the focus: that double-feeds the
    entire context and sends the gap agent searching every topic. */
export function buildScaffoldRequest({
    key, cfg, tabId, context, typed = '', frameOptions = [], theories = {}, knownRefs = [],
}: ScaffoldRequestInput): Record<string, any> | null {
    const { title, description } = context;
    // Decompose is the only highlight-driven scaffold, so its own highlight
    // (cfg.focus) wins; every other one grounds on the target first.
    const focusText: string = key === 'decompose'
        ? (cfg.focus?.trim?.() || context.focus)
        : (context.focus || cfg.focus?.trim?.() || '');

    let body: any = null;
    if (key === 'decompose') {
        if (!cfg.selectedConcepts?.length) return null;
        body = {
            operation: 'decompose', selectedText: focusText,
            nodeContent: { title, description },
            userInput: { subOperation: 'finalize', selectedConcepts: cfg.selectedConcepts, appendExplanations: cfg.appendExplanations, nodeId: tabId, theoreticalFrameworks: theories },
        };
    } else if (key === 'frame') {
        // Associate-style: the chosen/written framing lives in cfg.refinement
        // (a picked card fills it; the user may edit it or write their own).
        // Recover the framing type when the text still matches a suggested card.
        const framingText = (cfg.refinement || '').trim();
        if (!framingText) return null;
        const matched = frameOptions.find((o: any) => (o.framing || '').trim() === framingText);
        body = {
            operation: 'frame-finalize', selectedText: focusText,
            nodeContent: { title, description },
            userInput: { priorStepOutputs: '' },
            context: { nodeId: tabId, selectedFraming: framingText, framingType: matched?.type || '', refinement: '' },
        };
    } else if (key === 'elaborate') {
        body = {
            operation: 'elaborate', nodeContent: { title, description },
            userInput: { articleIds: cfg.paperIds || [], motivation: cfg.motivation || '', selectedText: focusText },
            context: { nodeId: tabId },
        };
    } else if (key === 'critique') {
        const isFreeform = (cfg.freeformPrompt || '').trim().length > 0;
        body = {
            operation: 'critique', selectedText: focusText,
            nodeContent: { title, description },
            userInput: isFreeform
                ? { mode: 'freeform', freeformPrompt: cfg.freeformPrompt, selectedText: focusText }
                : { mode: 'direct', criteria: metricsForSets(cfg.selectedSets || []) },
            context: { nodeId: tabId },
        };
    } else if (key === 'associate' || key === 'thinkOutsideBox') {
        // Dialogue scaffolds run one-shot (non-streaming): the backend
        // `-node` variant grounds a single, detailed development on the idea, steered
        // by the config seed and any typed direction.
        const steer = [cfg.seed?.trim?.(), typed].filter(Boolean).join('\n');
        body = {
            operation: skillByKey[key].editorBackendOp,
            selectedText: focusText,
            nodeContent: { title, description },
            userInput: { seed: steer, selectedText: focusText },
            context: { nodeId: tabId },
        };
    } else if (key === 'synthesize') {
        // Sources are the messages or passages the user selected on the
        // surface (cfg.sourceItems), each carrying its own text snapshot.
        const sources = ((cfg.sourceItems || []) as SynthSource[])
            .filter(it => it.text.trim())
            .map(it => ({ functionType: it.functionType || 'baseline_chat', selectedText: '', output: it.text }));
        if (!sources.length) return null;
        body = {
            operation: 'synthesize', selectedText: focusText,
            nodeContent: { title, description },
            userInput: { sourceAnnotations: sources, direction: cfg.direction || '' },
            context: { nodeId: tabId },
        };
    }
    if (!body) return null;
    // Papers already cited on this surface, with their ids. The context reaches
    // the model with citation ids stripped, so without this list a scaffold that
    // mentions an earlier paper can only write it as plain, unlinkable text.
    // Decompose's explanations deliberately carry no citations.
    if (key !== 'decompose' && knownRefs.length) {
        body.userInput = {
            ...(body.userInput || {}),
            knownRefs: knownRefs.map(r => ({ paperId: r.paperId, authors: (r.authors || []).slice(0, 3), year: r.year, title: r.title })),
        };
    }
    return body;
}

// Turn a structured scaffold's payload.output into display-ready section HTML,
// shared by the chat and the editor: markdownToHtml + transformCitations, so a result
// reads the same, with the same author-year citations, on both surfaces.
// Returns the body HTML plus the subset of refs actually cited in it.
export function scaffoldOutputToHtml(
    skill: FunctionType,
    cfg: any,
    output: any,
    baseRefs: RefEntry[],
    payloadRefs: RefEntry[],
): { html: string; markdown: string; citedRefs: RefEntry[] } {
    const allRefs = mergeReferences(baseRefs, payloadRefs);
    // Every branch builds ONE markdown string. The chat renders it with
    // ReactMarkdown (full GFM, same as plain chat); the HTML derived from it
    // feeds the editor, Copy and logging.
    const finish = (md: string) => {
        const html = stripLegacyRefsBlocks(transformCitations(markdownToHtml(md), allRefs));
        const markdown = md.replace(/(?:\n|^)\*\*(References|Sources)[:：]\*\*[\s\S]*$/i, '').trim();
        return { html, markdown, citedRefs: filterCitedReferences(html, allRefs) };
    };
    if (output == null) return { html: '<p><em>(no output)</em></p>', markdown: '*(no output)*', citedRefs: [] };
    if (typeof output === 'string') return finish(output);

    if (skill === 'decompose') {
        const expl = output.explanations || {};
        const concepts: string[] = cfg.selectedConcepts || [];
        const resultText = concepts
            .map(c => (expl[c] ? `**${c}**: ${expl[c]}` : c))
            .join('\n\n');
        // Definitions carry no citations; one grounding sentence names the sources.
        const grounding = (output.grounding || '').trim();
        return finish(grounding ? `${resultText}\n\n*${grounding}*` : resultText);
    }
    if (skill === 'critique') {
        if (Array.isArray(output)) {
            const criteria = metricsForSets(cfg.selectedSets || []);
            const built = output.map((c: any, i: number) => {
                const critDef = criteria[i];
                const desc = critDef?.description ? `*${critDef.description}*\n\n` : '';
                return `#### ${c.criterion || 'Criterion'}\n\n${desc}${(c.critique || '').trim()}`;
            }).join('\n\n');
            return finish(built);
        }
        return finish(output?.description || '');
    }
    if (skill === 'elaborate') {
        const structuredSections = [
            { key: 'problem_statement', heading: 'Problem Statement' },
            { key: 'related_work', heading: 'Related Work' },
            { key: 'proposed_solution', heading: 'Proposed Solution' },
            { key: 'evaluation_plan', heading: 'Evaluation Plan' },
        ];
        const parts = [(output.description || '').trim()];
        structuredSections.forEach(s => {
            if (output[s.key]) parts.push(`#### ${s.heading}\n\n${String(output[s.key]).trim()}`);
        });
        return finish(parts.filter(Boolean).join('\n\n'));
    }
    // frame / synthesize / fallback: optional name heading + description body.
    const nameHeading = output.name ? `**${output.name}**\n\n` : '';
    return finish(`${nameHeading}${output.description || ''}`);
}
