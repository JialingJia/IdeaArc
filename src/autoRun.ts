import type { FunctionType, RefEntry, SynthSource } from './types';
import { metricsForSets } from './types';
import { normalizeSeedSuggestions } from './components/scaffoldConfig';
import { buildScaffoldRequest, defaultSkillConfig, scaffoldOutputToHtml, FRAME_TYPE_LABELS } from './scaffoldRun';
import { skillByKey } from './skills';
import { mergeReferences, visibleText } from './utils';

// ---------------------------------------------------------------------------
// Auto mode: develops an idea by running the scaffolds one after another, choosing
// each move from the results so far. No React and no storage in here; the surface
// supplies the backend call and renders the run.
//
//   find        read the chat and the request, and settle which idea to develop
//   develop     run the moves the idea needs (each at most once)
//   synthesize  write one full version of the idea
//   critique    check it against the Idea Quality criteria
//   repair      if a criterion fails, run one move aimed at it, then synthesize
//               and critique again
//
// In guided mode the AI still chooses the moves, but the run pauses inside a move for
// the user to make its picks. They can hand the remaining picks to the AI at any point.
//
// There is no limit on the number of moves. A run ends when every criterion passes,
// or when one still fails after REPAIRS_PER_CRITERION repairs. Repairs are counted
// over the whole run, so it always ends.
// ---------------------------------------------------------------------------

const AUTO_FLAG_KEY = 'autoModeEnabled';

/** Auto mode is an extension of the study tool, so it stays hidden until it is
    switched on with /chat?auto=1 (?auto=0 hides it again). Remembered across reloads.
    On the separate auto-mode site (scripts/deploy-auto.sh) it is on from the start. */
export function autoModeAvailable(): boolean {
    try {
        const param = new URLSearchParams(window.location.search).get('auto');
        if (param !== null) localStorage.setItem(AUTO_FLAG_KEY, param === '1' ? '1' : '0');
        return (localStorage.getItem(AUTO_FLAG_KEY) ?? import.meta.env.VITE_AUTO_MODE) === '1';
    } catch { return false; }
}

/** Plain text that keeps headings, paragraphs and list items on lines of their own. */
const blockText = (html: string) =>
    visibleText(html.replace(/<\/(p|h[1-6]|ul|ol|blockquote|pre|table)>/gi, '$&\n\n').replace(/<\/(li|tr)>|<br\s*\/?>/gi, '$&\n'));

const DEVELOP_MOVES: FunctionType[] = ['frame', 'associate', 'thinkOutsideBox', 'elaborate', 'decompose'];
/** The criteria an idea is checked against, by the AI and by the user at the end. */
export const AUTO_CRITERIA_SET = 'research';
const REPAIRS_PER_CRITERION = 2;
const MAX_CONCEPTS = 4;
/** How much of the chat is read to find the idea. */
const BRIEF_MESSAGES = 30;
/** How much of each earlier result is sent along when choosing the next move. */
const STEP_DIGEST_CHARS = 1200;

export type AutoMode = 'auto' | 'guided';

/** A pick the run is waiting for (guided mode). */
export interface AutoChoice {
    id: string;
    stepId: string;
    question: string;
    options: { tag?: string; text: string }[];
    multiple: boolean;
    /** Options the AI would take. */
    suggested: number[];
    /** Start with the suggestion already selected. */
    preselect: boolean;
    /** The user may write their own answer instead; `initial` is a suggested text. */
    own?: { placeholder: string; initial: string };
    /** The user may add options of their own to the list; the text is the placeholder. */
    add?: string;
}
/** `text` is the user's own answer and replaces the options; `added` are options of their
    own, kept alongside the picked ones; 'auto' leaves this pick and all later ones to the AI. */
export type AutoAnswer = { indexes: number[]; text?: string; added?: string[] } | 'auto';

export interface AutoStep {
    id: string;
    move: FunctionType;
    status: 'running' | 'done' | 'failed';
    /** What was picked, or for a critique its outcome. Shown on the collapsed row. */
    summary: string;
    markdown?: string;
}

/** What the agent understood it should develop. */
export interface AutoBrief { title: string; idea: string; direction: string }

export interface AutoRun {
    status: 'running' | 'done' | 'stopped' | 'failed';
    mode: AutoMode;
    brief?: AutoBrief;
    steps: AutoStep[];
    pending?: AutoChoice;
    /** What is happening right now (only while running). */
    activity?: string;
    /** Criteria the final version still doesn't meet. */
    weakOn?: string[];
    /** The critique step that judged the final version. */
    verdictStep?: string;
}

export interface AutoVersion { markdown: string; html: string; text: string; refs: RefEntry[]; weakOn: string[] | null; verdictStep?: string }

export interface AutoStepRecord { move: FunctionType; pick: string; reason: string; result: string }

export interface AutoRunOptions {
    mode: AutoMode;
    /** What the user typed: a new idea, a direction for one in the chat, or nothing. */
    request: string;
    /** The chat to find the idea in, oldest first; only the target message if there is one. */
    messages: { role: 'user' | 'assistant'; text: string; refs: RefEntry[] }[];
    title: string;
    /** The run's own node in the knowledge graph, so papers found for other ideas stay out. */
    nodeId: string;
    onBrief?: (brief: AutoBrief) => void;
    signal: AbortSignal;
    /** One backend operation: resolves with the /api/agent response. */
    call: (body: Record<string, any>, onStatus: (text: string) => void, signal: AbortSignal) => Promise<any>;
    onChange: (run: AutoRun, refs: RefEntry[]) => void;
    /** Guided mode: resolves with the user's answer to a pick. */
    choose?: (choice: AutoChoice) => Promise<AutoAnswer>;
    onStep?: (record: AutoStepRecord) => void;
}

interface StepResult { move: FunctionType; pick: string; text: string }
interface Weakness { criterion: string; weakness: string }
interface Pick { indexes: number[]; text?: string; added?: string[]; reason: string }

/** Runs until the idea is done, stopped or failed; never throws. `final` is the best
    version written, or null if the run ended before there was one. */
export async function runAutoMode(o: AutoRunOptions): Promise<{ run: AutoRun; final: AutoVersion | null }> {
    const { nodeId, signal } = o;
    let title = o.title;
    /** The idea to develop, followed by the user's direction for it, if any. */
    let idea = '';
    let direction = '';
    let run: AutoRun = { status: 'running', mode: o.mode, steps: [] };
    let refs: RefEntry[] = [];
    const history: StepResult[] = [];
    let draft: AutoVersion | null = null;
    let best: AutoVersion | null = null;
    /** The version the user already had, when the run continues a written-up idea. */
    let given: AutoVersion | null = null;

    const update = (patch: Partial<AutoRun>) => { run = { ...run, ...patch }; o.onChange(run, refs); };
    const updateStep = (id: string, patch: Partial<AutoStep>) =>
        update({ steps: run.steps.map(s => (s.id === id ? { ...s, ...patch } : s)) });
    const checkStopped = () => { if (signal.aborted) throw new DOMException('Stopped', 'AbortError'); };

    /** Call the backend and read its answer, trying once more if the call fails or
        `read` can't use the answer (returns null). */
    const ask = async <T,>(body: Record<string, any>, read: (payload: any) => T | null, label: string): Promise<T> => {
        for (let attempt = 1; ; attempt++) {
            checkStopped();
            try {
                const data = await o.call(body, text => { if (!signal.aborted) update({ activity: label ? `${label}: ${text}` : text }); }, signal);
                checkStopped();
                const value = data?.payload ? read(data.payload) : null;
                if (value === null) throw new Error(`${body.operation} returned nothing usable`);
                return value;
            } catch (err) {
                if (signal.aborted || attempt === 2) throw err;
                console.warn(`Auto mode: retrying ${body.operation}`, err);
            }
        }
    };
    const decide = <T,>(operation: string, input: Record<string, any>) =>
        ask<T>({ operation, userInput: input }, p => p.output ?? null, '');

    /** Pause until the user answers, or the run is stopped. Null = the AI decides. */
    const askUser = async (choice: AutoChoice): Promise<Pick | null> => {
        if (run.mode !== 'guided' || !o.choose) return null;
        checkStopped();
        update({ pending: choice, activity: 'Waiting for your pick' });
        let onAbort = () => {};
        const stopped = new Promise<never>((_, reject) => {
            onAbort = () => reject(new DOMException('Stopped', 'AbortError'));
            signal.addEventListener('abort', onAbort);
        });
        try {
            const answer = await Promise.race([o.choose(choice), stopped]);
            update({ pending: undefined, activity: 'Working…', ...(answer === 'auto' ? { mode: 'auto' as const } : {}) });
            return answer === 'auto' ? null : { ...answer, reason: '' };
        } finally {
            signal.removeEventListener('abort', onAbort);
        }
    };

    const withDirection = (text: string) => (direction ? `${text}\n\nDirection from the author: ${direction}` : text);

    /** Read the chat and the request, and settle which idea to develop. */
    const findIdea = async () => {
        const messages = o.messages.slice(-BRIEF_MESSAGES);
        let found = { idea: o.request, source: null as number | null, direction: '', title: '', developed: false };
        if (messages.length) {
            update({ activity: 'Finding the idea…' });
            found = await decide('auto-brief', { request: o.request, messages: messages.map(({ role, text }) => ({ role, text })) });
        }
        direction = found.direction;
        idea = withDirection(found.idea);
        if (found.source !== null) refs = messages[found.source].refs;
        if (messages.length) {
            // The chat may be named after another idea.
            title = found.title;
            update({ brief: { title: found.title, idea: found.idea, direction } });
        }
        if (found.developed) draft = given = { markdown: '', html: '', text: found.idea, refs, weakOn: null };
        o.onBrief?.({ title: found.title, idea: found.idea, direction });
    };

    /** Settle one pick: the AI makes it, and in guided mode that is only a suggestion. */
    const pickFrom = async (stepId: string, question: string, options: AutoChoice['options'], goal: string,
        { max = 1, own, add }: { max?: number; own?: string; add?: string } = {}): Promise<Pick> => {
        const out = await decide<{ picks: number[]; reason: string }>('auto-pick', {
            idea: draft ? withDirection(draft.text) : idea, goal, question, max, options: options.map(p => (p.tag ? `${p.tag}: ${p.text}` : p.text)),
        });
        const answer = await askUser({
            id: crypto.randomUUID(), stepId, question, options, multiple: max > 1, suggested: out.picks, preselect: false,
            own: own ? { placeholder: own, initial: '' } : undefined, add,
        });
        return answer ?? { indexes: out.picks, reason: out.reason };
    };

    /** What a move sees: the original idea and this round's results as background, and
        the current full version (once there is one) as its subject. */
    const contextFor = (round: StepResult[]) => ({
        title,
        description: [idea, ...round.map(s => `[${skillByKey[s.move].label} result]\n${s.text}`)].join('\n\n'),
        focus: draft?.text ?? '',
    });

    /** Settle a move's options: the same ones the composer offers for that scaffold. */
    const configure = async (stepId: string, move: FunctionType, steer: string, ctx: ReturnType<typeof contextFor>, label: string) => {
        const nodeContent = { title: ctx.title, description: ctx.description };
        const subject = ctx.focus || ctx.description;
        const cfg: any = defaultSkillConfig(move);
        const list = (p: any) => (Array.isArray(p.output) && p.output.length ? p.output : null);

        if (move === 'frame') {
            const options = await ask<{ type: string; framing: string }[]>(
                { operation: 'frame', selectedText: subject, nodeContent, userInput: {} },
                p => { const ok = (list(p) || []).filter((f: any) => f?.framing?.trim?.()); return ok.length ? ok : null; }, label);
            const pick = await pickFrom(stepId, 'Which framing of the problem is strongest?',
                options.map(f => ({ tag: FRAME_TYPE_LABELS[f.type] || f.type, text: f.framing })), steer, { own: 'Or write your own framing…' });
            if (pick.text) {
                cfg.refinement = pick.text;
                return { cfg, reason: '', summary: pick.text, frameOptions: options };
            }
            const chosen = options[pick.indexes[0]];
            cfg.refinement = chosen.framing;
            return { cfg, reason: pick.reason, summary: `${FRAME_TYPE_LABELS[chosen.type] || chosen.type}: ${chosen.framing}`, frameOptions: options };
        }
        if (move === 'associate' || move === 'thinkOutsideBox') {
            const operation = move === 'associate' ? 'associate-seed' : 'think-outside-the-box-seed';
            const seeds = await ask({ operation, selectedText: ctx.focus, nodeContent, userInput: { existingSeeds: [] } },
                p => { const s = normalizeSeedSuggestions(p.output); return s.length ? s : null; }, label);
            const pick = await pickFrom(stepId, 'Which direction is most promising?', seeds, steer, { own: 'Or write your own direction…' });
            if (pick.text) {
                cfg.seed = pick.text;
                return { cfg, reason: '', summary: pick.text };
            }
            const chosen = seeds[pick.indexes[0]];
            cfg.seed = chosen.text;
            return { cfg, reason: pick.reason, summary: chosen.tag };
        }
        if (move === 'decompose') {
            const decompose = (subOperation: string, extra: Record<string, any>) => ({
                operation: 'decompose', selectedText: subject, nodeContent, userInput: { subOperation, ...extra },
            });
            const concepts = await ask<string[]>(decompose('extract', {}), list, label);
            const pick = await pickFrom(stepId, 'Which concept most needs breaking down?', concepts.map(text => ({ text })), steer);
            const concept = concepts[pick.indexes[0]];
            const groups = (p: any): Record<string, string[]> => Object.fromEntries(
                Object.entries(p.output || {}).filter(([k, v]) => k !== 'Error' && Array.isArray(v) && v.length)) as Record<string, string[]>;
            const [domains, theories] = await Promise.all([
                ask(decompose('concept_domains', { concept }), p => { const g = groups(p); return Object.keys(g).length ? g : null; }, label),
                ask(decompose('theoretical_taxonomy', { concept }), groups, label),
            ]);
            const parts: { tag: string; text: string }[] = [];
            for (const [tag, texts] of [...Object.entries(theories), ...Object.entries(domains)]) {
                for (const text of texts) if (!parts.some(p => p.text === text)) parts.push({ tag, text });
            }
            const kept = await pickFrom(stepId, `Which parts of "${concept}" matter most for this idea?`, parts, steer,
                { max: MAX_CONCEPTS, add: 'Add your own sub-concept…' });
            cfg.focus = subject;
            cfg.activeConcept = concept;
            cfg.selectedConcepts = [...kept.indexes.map(i => parts[i].text), ...(kept.added ?? [])];
            return { cfg, reason: `${pick.reason} ${kept.reason}`.trim(), summary: `${concept}: ${cfg.selectedConcepts.join(', ')}`, theories };
        }
        // Elaborate has no options: its focus is the part it was chosen to work on.
        const focus = await askUser({
            id: crypto.randomUUID(), stepId, question: 'What should be expanded with detail?', options: [], multiple: false,
            suggested: [], preselect: false, own: { placeholder: 'The part to expand…', initial: steer },
        });
        cfg.motivation = focus?.text ?? steer;
        return { cfg, reason: '', summary: cfg.motivation };
    };

    /** Run one move as a visible step and keep its result. */
    const runMove = async (move: FunctionType, prepare: (label: string, stepId: string) => Promise<{
        cfg: any; summary: string; reason: string; ctx: { title: string; description: string; focus: string };
        frameOptions?: any[]; theories?: Record<string, string[]>; extraInput?: Record<string, any>;
    }>, why = '') => {
        const id = crypto.randomUUID();
        const label = skillByKey[move].label;
        update({ steps: [...run.steps, { id, move, status: 'running', summary: '' }], activity: `Using ${label}…` });
        try {
            const p = await prepare(label, id);
            updateStep(id, { summary: p.summary });
            update({ activity: `Using ${label}…` });
            const body = buildScaffoldRequest({
                key: move, cfg: p.cfg, tabId: nodeId, context: p.ctx, knownRefs: refs, frameOptions: p.frameOptions, theories: p.theories,
            });
            if (!body) throw new Error(`${label} could not be set up`);
            if (p.extraInput) body.userInput = { ...body.userInput, ...p.extraInput };
            const result = await ask(body, payload => {
                if (payload.output == null) return null;
                const payloadRefs: RefEntry[] = payload.refsStructured || [];
                const rendered = scaffoldOutputToHtml(move, p.cfg, payload.output, refs, payloadRefs);
                const text = blockText(rendered.html);
                return text ? { ...rendered, text, cited: rendered.citedRefs.length ? rendered.citedRefs : payloadRefs } : null;
            }, label);
            refs = mergeReferences(refs, result.cited);
            updateStep(id, { status: 'done', markdown: result.markdown });
            history.push({ move, pick: p.summary, text: result.text });
            o.onStep?.({ move, pick: p.summary, reason: [why, p.reason].filter(Boolean).join(' '), result: result.text });
            return { id, ...result };
        } catch (err) {
            updateStep(id, { status: 'failed' });
            throw err;
        }
    };

    const chooseMove = (allowed: FunctionType[], weakness?: Weakness) => {
        update({ activity: 'Choosing the next move…' });
        return decide<{ move: FunctionType; steer: string; reason: string }>('auto-next', {
            idea, draft: draft?.text ?? '', allowed, weakness,
            steps: history.map(s => ({ move: s.move, pick: s.pick, result: s.text.slice(0, STEP_DIGEST_CHARS) })),
        });
    };
    const develop = async (next: { move: FunctionType; steer: string; reason: string }, round: StepResult[]) => {
        const ctx = contextFor(round);
        await runMove(next.move, async (label, stepId) => ({ ctx, ...(await configure(stepId, next.move, next.steer, ctx, label)) }), next.reason);
        round.push(history[history.length - 1]);
    };

    const synthesize = async (sources: StepResult[], weakness?: Weakness) => {
        const cfg: any = defaultSkillConfig('synthesize');
        const previous: SynthSource[] = draft ? [{ id: 'current', text: draft.text, functionType: 'synthesize' }] : [];
        cfg.direction = weakness
            ? `Source 1 is the current full version. Revise it to fix this weakness while keeping what already works: ${weakness.weakness}`
            : draft
                ? 'Source 1 is the current full version. Develop it with the other sources while keeping what already works.'
                : '';
        const r = await runMove('synthesize', async (_label, stepId) => {
            // A repair always combines the critique and its fix, so only the first
            // version, with several results to draw on, leaves something to pick.
            const answer = !weakness && sources.length > 1 ? await askUser({
                id: crypto.randomUUID(), stepId, question: 'Which results should go into the full version?', multiple: true,
                options: sources.map(s => ({ tag: skillByKey[s.move].label, text: s.pick })),
                suggested: [], preselect: true,
            }) : null;
            const used = answer ? answer.indexes.map(i => sources[i]) : sources;
            cfg.sourceItems = [...previous, ...used.map((s, i): SynthSource => ({ id: String(i), text: s.text, functionType: s.move }))];
            return {
                cfg, reason: '', summary: `${draft ? 'Revised' : 'Full'} version`,
                ctx: { title, description: idea, focus: idea }, extraInput: { fullVersion: true },
            };
        });
        draft = { markdown: r.markdown, html: r.html, text: r.text, refs: r.cited, weakOn: null };
    };

    /** Critique the current version; returns the criteria it doesn't meet. */
    const critique = async (): Promise<Weakness[]> => {
        const version = draft!;
        const cfg: any = { ...defaultSkillConfig('critique'), selectedSets: [AUTO_CRITERIA_SET] };
        const r = await runMove('critique', async () => ({
            cfg, reason: '', summary: 'Idea Quality', ctx: { title, description: version.text, focus: '' },
        }));
        update({ activity: 'Checking the idea…' });
        const { verdicts, stronger } = await decide<{ verdicts: { criterion: string; pass: boolean; weakness: string }[]; stronger: boolean }>('auto-judge', {
            draft: version.text, earlier: best?.text ?? '', critique: r.text, criteria: metricsForSets([AUTO_CRITERIA_SET]),
        });
        const weak = verdicts.filter(v => !v.pass);
        version.weakOn = weak.map(v => v.criterion);
        version.verdictStep = r.id;
        updateStep(r.id, { summary: weak.length ? `Weak on ${version.weakOn.join(', ').toLowerCase()}` : 'All criteria met' });
        // A repair can also make the idea worse, so the final idea is the strongest version,
        // not simply the last. A version that meets every criterion ends the run and wins.
        if (!best || stronger || !weak.length) best = version;
        return weak;
    };

    const finish = (status: AutoRun['status']) => {
        // The version the user started from is not a result.
        const final = best ?? (draft === given ? null : draft);
        update({
            status, activity: undefined, pending: undefined, weakOn: final?.weakOn ?? undefined, verdictStep: final?.verdictStep,
            // The step that was interrupted by Stop or an error has no result.
            steps: run.steps.map(s => (s.status === 'running' ? { ...s, status: 'failed' } : s)),
        });
        return { run, final };
    };

    try {
        await findIdea();

        // Develop: only the moves this idea needs, then a first full version.
        const round: StepResult[] = [];
        while (round.length < DEVELOP_MOVES.length) {
            const unused = DEVELOP_MOVES.filter(m => !round.some(s => s.move === m));
            const next = await chooseMove(round.length ? [...unused, 'synthesize'] : unused);
            if (next.move === 'synthesize') break;
            await develop(next, round);
        }
        await synthesize(round);

        // Critique and repair until it passes, or a weakness won't go away.
        const repairs: Record<string, number> = {};
        const tried = (w: Weakness) => repairs[w.criterion] ?? 0;
        for (;;) {
            const weak = await critique();
            if (!weak.length || weak.some(w => tried(w) >= REPAIRS_PER_CRITERION)) return finish('done');
            const target = weak.reduce((a, b) => (tried(b) < tried(a) ? b : a));
            repairs[target.criterion] = tried(target) + 1;
            const findings = history[history.length - 1];
            const repair: StepResult[] = [];
            await develop(await chooseMove(DEVELOP_MOVES, target), repair);
            await synthesize([findings, ...repair], target);
        }
    } catch (err) {
        if (signal.aborted) return finish('stopped');
        console.error('Auto mode failed:', err);
        return finish('failed');
    }
}
