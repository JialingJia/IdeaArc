import { useEffect, useRef, useState } from 'react';
import type { AnnotationConfig, FunctionType, RefEntry } from '../types';
import { apiFetch } from '../services/api';
import { normalizeSeedSuggestions } from '../components/scaffoldConfig';
import { buildScaffoldRequest, defaultSkillConfig, type ScaffoldContext } from '../scaffoldRun';

// ---------------------------------------------------------------------------
// The state behind the "/" scaffold composer: which scaffold is armed, how it is
// configured, and the options the backend generated for it. Surface-agnostic: the
// chat and the editor each say what a scaffold is grounded on, and own what happens
// with the result.
// ---------------------------------------------------------------------------

interface ScaffoldSessionArgs {
    tabId: string | null;
    /** Identity of the current target (message or passage); null = none. Suggestions
        generated for one target are dropped when it changes. */
    targetId: string | null;
    /** Grounding while generating suggestions (framings, directions, concepts). */
    getOptionContext: () => ScaffoldContext;
    /** Grounding for the run itself. */
    getRunContext: () => ScaffoldContext;
}

// The seed op that pre-generates tagged directions for the two dialogue scaffolds.
const SEED_OP: Partial<Record<FunctionType, string>> = {
    associate: 'associate-seed',
    thinkOutsideBox: 'think-outside-the-box-seed',
};
const TARGET_GROUNDED: FunctionType[] = ['frame', 'associate', 'thinkOutsideBox'];

const callAgent = (body: Record<string, any>) => apiFetch('/api/agent', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
}).then(r => r.json());

export function useScaffoldSession({ tabId, targetId, getOptionContext, getRunContext }: ScaffoldSessionArgs) {
    const [armedSkill, setArmedSkill] = useState<FunctionType | null>(null);
    const [skillConfigs, setSkillConfigs] = useState<Record<string, AnnotationConfig>>({});
    const [skillOptions, setSkillOptions] = useState<Record<string, any>>({});
    // Detected theoretical taxonomies for decompose (framework name -> subtypes).
    const [skillTheories, setSkillTheories] = useState<Record<string, Record<string, string[]>>>({});

    const reset = () => {
        setArmedSkill(null);
        setSkillConfigs({});
        setSkillOptions({});
        setSkillTheories({});
    };

    // Scaffold state is per tab (e.g. synthesize's sources live in that tab). Swapped
    // during render so a selection never shows up in another tab.
    const [stateTabId, setStateTabId] = useState(tabId);
    if (stateTabId !== tabId) {
        setStateTabId(tabId);
        reset();
    }

    // Async results must not land in a different tab, on a different target, or on a
    // different decompose passage/concept than the one they were generated for.
    const liveRef = useRef({ tabId, targetId, configs: skillConfigs });
    liveRef.current = { tabId, targetId, configs: skillConfigs };
    const decomposeSubject = () => {
        const c = liveRef.current.configs.decompose as any;
        return `${c?.focus ?? ''}|${c?.activeConcept ?? ''}`;
    };

    // Changing the target invalidates the suggestions grounded on it, and any pick
    // taken from them. The composer then regenerates (its key includes the target).
    const prevTargetRef = useRef(targetId);
    useEffect(() => {
        if (prevTargetRef.current === targetId) return;
        prevTargetRef.current = targetId;
        setSkillOptions(prev => {
            const n = { ...prev };
            for (const k of TARGET_GROUNDED) delete n[k];
            return n;
        });
        setSkillConfigs(prev => {
            const n = { ...prev };
            const framings = new Set(((skillOptions.frame || []) as any[]).map(o => (o?.framing ?? '').trim()));
            const fr = n.frame as any;
            if (fr?.refinement && framings.has(fr.refinement.trim())) n.frame = { ...fr, refinement: '' };
            for (const k of ['associate', 'thinkOutsideBox'] as FunctionType[]) {
                const c = n[k] as any;
                const seeds = new Set(normalizeSeedSuggestions(skillOptions[k]).map(s => s.text.trim()));
                if (c?.seed && seeds.has(c.seed.trim())) n[k] = { ...c, seed: '' };
            }
            return n;
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [targetId]);

    const configFor = (key: FunctionType): AnnotationConfig => skillConfigs[key] ?? defaultSkillConfig(key);
    const patchConfig = (key: FunctionType, patch: Record<string, any>) =>
        setSkillConfigs(prev => ({ ...prev, [key]: { ...(prev[key] ?? defaultSkillConfig(key)), ...patch } as AnnotationConfig }));

    /** Point decompose at a passage ('' = wait for one) and drop what it generated for
        the previous one. The composer extracts the concepts once there is a focus. */
    const setDecomposeFocus = (focus: string) => {
        patchConfig('decompose', { focus, selectedConcepts: [], activeConcept: '', extractedConcepts: [] });
        setSkillOptions(prev => { const n = { ...prev }; delete n.decompose; return n; });
        setSkillTheories(prev => { const n = { ...prev }; delete n.decompose; return n; });
    };

    /** Arm a scaffold. Frame framings and associate/TOB directions persist across
        re-arming; only decompose starts over. */
    const selectSkill = (key: FunctionType) => {
        setArmedSkill(key);
        if (key === 'decompose') setDecomposeFocus('');
    };
    const clearSkill = () => setArmedSkill(null);

    /** First generation for the armed scaffold: framings, concepts or directions. */
    const generateOptions = async (key: FunctionType) => {
        const { title, description, focus } = getOptionContext();
        const nodeContent = { title, description };
        const isStale = () => liveRef.current.tabId !== tabId || liveRef.current.targetId !== targetId;
        try {
            if (key === 'decompose') {
                if (skillOptions.decompose) return;
                // Extract the concepts to pick from; the breakdown runs once one is picked.
                const subject = decomposeSubject();
                const passage = (configFor('decompose') as any).focus?.trim?.() || focus || description;
                const data = await callAgent({ operation: 'decompose', selectedText: passage, nodeContent, userInput: { nodeId: tabId, subOperation: 'extract' } });
                if (liveRef.current.tabId !== tabId || decomposeSubject() !== subject) return;
                patchConfig('decompose', { extractedConcepts: data.payload?.extractedConcepts || data.payload?.output || [], activeConcept: '', selectedConcepts: [] });
                setSkillOptions(prev => ({ ...prev, decompose: {} }));
                setSkillTheories(prev => ({ ...prev, decompose: {} }));
            } else if (key === 'frame') {
                const data = await callAgent({ operation: 'frame', selectedText: focus || description, nodeContent, userInput: { nodeId: tabId } });
                if (isStale()) return;
                setSkillOptions(prev => ({ ...prev, frame: data.payload?.output ?? [] }));
            } else if (SEED_OP[key]) {
                if (skillOptions[key]) return;
                const data = await callAgent({ operation: SEED_OP[key], selectedText: focus, nodeContent, userInput: { nodeId: tabId, existingSeeds: [] } });
                if (isStale()) return;
                setSkillOptions(prev => ({ ...prev, [key]: data.payload?.output ?? [] }));
            }
        } catch (err) { console.error('Option generation failed:', err); }
    };

    /** Swap the suggested directions for a fresh set, passing the current ones as
        exclusions. The picked or written direction lives in the config, so it survives. */
    const regenerate = async (key: FunctionType) => {
        const { title, description, focus } = getOptionContext();
        const nodeContent = { title, description };
        const isStale = () => liveRef.current.tabId !== tabId || liveRef.current.targetId !== targetId;
        try {
            if (key === 'frame') {
                const data = await callAgent({ operation: 'frame', selectedText: focus || description, nodeContent, userInput: { subOperation: 'more', existingFramings: skillOptions.frame || [], refinement: '' } });
                const output = data.payload?.output;
                if (isStale()) return;
                if (Array.isArray(output) && output.length) setSkillOptions(prev => ({ ...prev, frame: output }));
            } else if (SEED_OP[key]) {
                const existingSeeds = normalizeSeedSuggestions(skillOptions[key]).map(s => s.text);
                const data = await callAgent({ operation: SEED_OP[key], selectedText: focus, nodeContent, userInput: { nodeId: tabId, existingSeeds } });
                if (isStale()) return;
                setSkillOptions(prev => ({ ...prev, [key]: data.payload?.output ?? [] }));
            }
        } catch (err) { console.error('Regenerate failed:', err); }
    };

    const callDecompose = (subOperation: string, concept: string, extra: Record<string, any> = {}) => {
        const { title, description, focus } = getOptionContext();
        return callAgent({
            operation: 'decompose',
            selectedText: (configFor('decompose') as any).focus?.trim?.() || focus,
            nodeContent: { title, description },
            userInput: { nodeId: tabId, subOperation, concept, ...extra },
        }).then(d => d.payload?.output || {});
    };

    /** Decompose: break a picked concept down by research domain and by theory. */
    const pickConcept = async (concept: string) => {
        patchConfig('decompose', { activeConcept: concept, selectedConcepts: [] });
        const subject = `${(configFor('decompose') as any).focus ?? ''}|${concept}`;
        try {
            const [domains, frameworks] = await Promise.all([callDecompose('concept_domains', concept), callDecompose('theoretical_taxonomy', concept)]);
            if (liveRef.current.tabId !== tabId || decomposeSubject() !== subject) return;
            setSkillOptions(prev => ({ ...prev, decompose: domains }));
            setSkillTheories(prev => ({ ...prev, decompose: frameworks }));
        } catch (e) { console.error('Concept breakdown failed:', e); }
    };

    /** Decompose: more concepts under one domain, more domains, or more frameworks. */
    const decomposeMore = async (kind: 'concepts' | 'domains' | 'frameworks', domain?: string) => {
        const concept = (configFor('decompose') as any).activeConcept || '';
        const subject = decomposeSubject();
        const isStale = () => liveRef.current.tabId !== tabId || decomposeSubject() !== subject;
        const mergeInto = (prev: Record<string, any>, out: Record<string, any>) => {
            const cur = { ...(prev.decompose || {}) };
            for (const [k, cs] of Object.entries(out)) cur[k] = Array.from(new Set([...(cur[k] || []), ...(cs as string[])]));
            return { ...prev, decompose: cur };
        };
        try {
            if (kind === 'concepts' && domain) {
                const out = await callDecompose('more_concepts', concept, { domain, existingConcepts: skillOptions.decompose?.[domain] || [] });
                if (!isStale()) setSkillOptions(prev => mergeInto(prev, out));
            } else if (kind === 'domains') {
                const out = await callDecompose('more_domains', concept, { existingDomains: Object.keys(skillOptions.decompose || {}) });
                // A domain that is already listed keeps its concepts as they are.
                if (!isStale()) setSkillOptions(prev => ({ ...prev, decompose: { ...prev.decompose, ...out, ...prev.decompose } }));
            } else if (kind === 'frameworks') {
                const out = await callDecompose('more_frameworks', concept, { existingFrameworks: Object.keys(skillTheories.decompose || {}) });
                if (!isStale()) setSkillTheories(prev => mergeInto(prev, out));
            }
        } catch (e) { console.error('Decompose more failed:', e); }
    };

    /** The backend request for running `key` as configured, or null if it isn't ready. */
    const buildRequest = (key: FunctionType, { typed = '', knownRefs = [] }: { typed?: string; knownRefs?: RefEntry[] } = {}) =>
        buildScaffoldRequest({
            key, cfg: configFor(key), tabId, context: getRunContext(), typed, knownRefs,
            frameOptions: skillOptions.frame || [],
            theories: skillTheories.decompose || {},
        });

    return {
        armedSkill, skillOptions, skillTheories,
        configFor, patchConfig, selectSkill, clearSkill, reset, setDecomposeFocus,
        generateOptions, regenerate, pickConcept, decomposeMore, buildRequest,
    };
}
