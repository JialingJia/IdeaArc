import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Send, Play, X, Highlighter, Crosshair, Loader2, Search, ExternalLink, BookOpen, RefreshCw, Check } from 'lucide-react';
import type { AnnotationConfig, FunctionType } from '../types';
import { CRITIQUE_FRAMEWORKS } from '../types';
import { SKILLS, skillByKey, SKILL_COLORS } from '../skills';
import { ScaffoldPickerMenu } from './ScaffoldPickerMenu';
import {
    normalizeSeedSuggestions, deriveSeedTag,
    adoptSteerPatch, typedSteerPatch, SEED_STEER_KEYS, FRAME_STEER_KEYS,
    recordSearchPatch, attributePaperPatch,
    type SteerKeys,
} from './scaffoldConfig';
import type { AutoMode } from '../autoRun';
import { usePaperSearch } from '../hooks/usePaperSearch';

// ---------------------------------------------------------------------------
// ScaffoldSlashComposer — the "/"-triggered scaffold composer. Slash mode is
// PANEL-FREE: every scaffold is driven entirely from the composer.
//
//   type "/"  →  menu of the 7 scaffolds (keyboard-navigable, with descriptions)
//   pick one  →  a breadcrumb chip ("/ Frame") + the scaffold's free-text field
//                becomes the composer input
//   options   →  AI suggestions / framings / concepts cascade as pickable rows
//   targets   →  highlight a passage on the surface, select messages on the
//                surface, or search papers inline — no configure panel
//
// Used by the chat (as its message box) and by the editor (opened by "/" on an empty
// line, see EditorScaffoldLayer). State lives in useScaffoldSession; running a scaffold
// is up to the surface.
// ---------------------------------------------------------------------------

// Scaffolds that need a target picked before Enter can run (highlight / on-surface
// select); the rest are fully typeable inline.
const PANEL_REQUIRED = new Set<FunctionType>(['frame', 'decompose', 'synthesize']);

// The single config field each scaffold's inline free-text writes to. Decompose
// has no inline text (its work is concept selection).
const INLINE_FIELD: Partial<Record<FunctionType, string>> = {
    associate: 'seed',
    thinkOutsideBox: 'seed',
    elaborate: 'motivation',
    critique: 'freeformPrompt',
    frame: 'refinement',
    synthesize: 'direction',
};

const INLINE_PLACEHOLDER: Partial<Record<FunctionType, string>> = {
    associate: 'connect this to biology, economics, a specific analogy… (or leave blank)',
    thinkOutsideBox: 'what assumption should we overturn? (or leave blank)',
    elaborate: 'what aspect to expand with detail…',
    critique: 'focus on one point, e.g. “is the evidence sufficient?”',
    frame: 'pick a framing above, or write your own problem statement…',
    synthesize: 'what to synthesize, e.g. a unifying framework…',
    decompose: 'pick concepts above, then send…',
};

/** The same hints worded for the editor: options open below the line, and there is a
    Run button instead of a message to send. */
function editorPlaceholder(key: FunctionType): string {
    const hint = (INLINE_PLACEHOLDER[key] || 'Type…').replace('above', 'below').replace('then send', 'then run');
    return hint[0].toUpperCase() + hint.slice(1);
}

// Scaffolds whose inline field is ALSO fillable by picking a generated option, and
// so needs a provenance tag on every write (study log). The rest of the inline
// fields — elaborate's motivation, critique's focus, synthesize's direction — have
// no option cascade behind them, so they are manual by construction.
const STEER_KEYS: Partial<Record<FunctionType, SteerKeys>> = {
    associate: SEED_STEER_KEYS,
    thinkOutsideBox: SEED_STEER_KEYS,
    frame: FRAME_STEER_KEYS,
};

const FRAME_TYPE_LABELS: Record<string, string> = {
    gap: 'Gap', tension: 'Tension', anomaly: 'Anomaly', design: 'Design Problem',
};

export interface ScaffoldSlashComposerProps {
    armedSkill: FunctionType | null;
    chatInput: string;
    onChatInput: (v: string) => void;
    busy: boolean;
    noConversation: boolean;
    configFor: (key: FunctionType) => AnnotationConfig;
    skillOptions: Record<string, any>;
    skillTheories: Record<string, Record<string, string[]>>;
    /** Arm a scaffold (resets decompose). */
    onSelectSkill: (key: FunctionType) => void;
    /** Disarm + clear the breadcrumb. */
    onClearSkill: () => void;
    patchConfig: (key: FunctionType, patch: Record<string, any>) => void;
    /** Frame/Decompose: generate framings / extract concepts from the highlighted focus. */
    onGenerateOptions: (key: FunctionType) => Promise<void> | void;
    /** Frame/Associate/TOB: replace the AI-suggested directions with a fresh set. */
    onRegenerate: (key: FunctionType) => Promise<void> | void;
    /** Decompose: pick an extracted concept → fetch its sub-concepts. */
    onPickConcept: (concept: string) => Promise<void> | void;
    /** Decompose: grow sub-concepts — more under a domain, more domains, more frameworks. */
    onDecomposeMore: (kind: 'concepts' | 'domains' | 'frameworks', domain?: string) => Promise<void> | void;
    /** Text the scaffold is pointed at: a chat message or an editor passage (null when none). */
    targetSnippet: string | null;
    /** Id of the "Use as target" message (null = recent context). Target-grounded
        suggestions regenerate when it changes. */
    targetId?: string | null;
    /** Clear the active target message. */
    onClearTarget: () => void;
    /** Run the armed scaffold (or send a plain message when nothing is armed). */
    onSend: () => void;
    textareaRef: RefObject<HTMLTextAreaElement>;
    /** First-run tour: a lined-up search query for Elaborate. When Elaborate is armed the
        paper search opens with it filled in and the user is guided to Search + pick. */
    elaborateGuide?: { query: string; motivation?: string } | null;
    /** First-run tour: a broad term the guide suggested for Decompose. While no passage is
        highlighted, a pulsing "Use" button sets it as the focus (same as highlighting it). */
    decomposeGuide?: string | null;
    /** First-run tour: show one-line pointers (Critique framework, Decompose steps, highlighted Select-to-synthesize). */
    tourActive?: boolean;
    /** Where the composer sits. In the editor it exists only to run a scaffold: it opens
        on the skill menu and leaves through `onExit` instead of sending messages. */
    surface?: 'chat' | 'editor';
    /** Editor: close the composer. `text` is what the user typed that wasn't a skill. */
    onExit?: (text: string) => void;
    /** Auto mode (when available): whether it is armed, and how to change that.
        The text box then holds the idea to develop. */
    auto?: { armed: boolean; setArmed: (on: boolean) => void; mode: AutoMode; setMode: (mode: AutoMode) => void };
    /** Editor: plain writing requests. What is typed after "/" is one unless it matches a
        scaffold; armed, the text box holds the request. */
    ask?: { armed: boolean; setArmed: (on: boolean) => void; send: (request: string) => void };
}

/** What was typed after "/", when it names no scaffold (nor auto mode) and so is a plain request. */
export function plainRequest(input: string, autoAvailable: boolean): string {
    const text = input.startsWith('/') ? input.slice(1).trim() : '';
    const typed = text.toLowerCase();
    return SKILLS.some(s => s.label.toLowerCase().includes(typed)) || (autoAvailable && 'auto'.includes(typed)) ? '' : text;
}

type CascadeRow = { tag: string; text: string; selected: boolean; pick: () => void; multi: boolean; keepOpen?: boolean };

export function ScaffoldSlashComposer({
    armedSkill, chatInput, onChatInput, busy, noConversation,
    configFor, skillOptions, skillTheories,
    onSelectSkill, onClearSkill, patchConfig, onGenerateOptions, onRegenerate, onPickConcept, onDecomposeMore,
    targetSnippet, targetId = null, onClearTarget, onSend, textareaRef, elaborateGuide = null, decomposeGuide = null, tourActive = false,
    surface = 'chat', onExit, auto, ask,
}: ScaffoldSlashComposerProps) {
    const [menuOpen, setMenuOpen] = useState(surface === 'editor');
    const inEditor = surface === 'editor';
    const [menuLevel, setMenuLevel] = useState<'skills' | 'options'>('skills');
    const [hi, setHi] = useState(0);
    const [generating, setGenerating] = useState(false);
    const [regenerating, setRegenerating] = useState(false);
    const [decomposeBusy, setDecomposeBusy] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);

    // Elaborate inline paper search (with scroll pagination).
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');

    const cfg = armedSkill ? (configFor(armedSkill) as any) : null;
    const paperSearch = usePaperSearch(cfg?.paperIds || []);
    const { results: searchResults, isSearching, isLoadingMore, hasMore } = paperSearch;
    const inlineField = armedSkill ? INLINE_FIELD[armedSkill] : undefined;
    const accent = armedSkill ? SKILL_COLORS[armedSkill] : '#3b82f6';

    // The composer input is bound to the armed scaffold's inline field (what you
    // type IS the parameter); with nothing armed it's a plain chat message.
    const inputValue = inlineField && cfg ? (cfg[inlineField] ?? '') : chatInput;
    const setInputValue = (v: string) => {
        if (!armedSkill || !inlineField) { onChatInput(v); return; }
        // Typing into a field that a generated option can also fill: tag the write
        // so the log separates a self-authored steer from an edited suggestion.
        const keys = STEER_KEYS[armedSkill];
        patchConfig(armedSkill, keys
            ? typedSteerPatch(inlineField, v, cfg?.[keys.adopted], keys)
            : { [inlineField]: v });
    };

    // Auto-grow the composer textarea to fit its content (per wrapped line, capped).
    // With box-sizing: border-box, scrollHeight excludes the border, so add the
    // border back (offsetHeight − clientHeight) or a single line overflows by ~2px
    // and shows a spurious scrollbar at rest.
    useLayoutEffect(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        const border = el.offsetHeight - el.clientHeight;
        el.style.height = `${Math.min(el.scrollHeight + border, 150)}px`;
    }, [inputValue, textareaRef]);

    // ----- Frame / Decompose target-first state ------------------------------
    const focusText: string = (cfg?.focus ?? '').trim();
    // Frame is not highlight-driven — it grounds on the target/recent context and
    // pre-generates framings on arm; only decompose still gates on a highlight.
    const needsFocus = armedSkill === 'decompose' && !focusText;
    const hasFrameOptions = armedSkill === 'frame' && Array.isArray(skillOptions.frame) && skillOptions.frame.length > 0;
    const hasExtractedConcepts = armedSkill === 'decompose' && (cfg?.extractedConcepts?.length ?? 0) > 0;
    const needsGenerate =
        (armedSkill === 'frame' && !needsFocus && !hasFrameOptions) ||
        (armedSkill === 'decompose' && !needsFocus && !hasExtractedConcepts);

    // Associate / Think-Outside-the-Box: the pre-generated tagged directions.
    const seeds = (armedSkill === 'associate' || armedSkill === 'thinkOutsideBox')
        ? normalizeSeedSuggestions(skillOptions[armedSkill]) : [];
    const hasSeeds = seeds.length > 0;
    const seedLoading = (armedSkill === 'associate' || armedSkill === 'thinkOutsideBox') && generating && !hasSeeds;

    // Decompose stage-2: sub-concepts grouped by research domain + theory framework.
    const decomposeActive = armedSkill === 'decompose' && !!cfg?.activeConcept;
    const decomposeDomains: Record<string, string[]> = decomposeActive ? (skillOptions.decompose || {}) : {};
    const decomposeFrameworks: Record<string, string[]> = decomposeActive ? (skillTheories.decompose || {}) : {};
    const hasDecomposeGroups = Object.keys(decomposeDomains).length > 0 || Object.keys(decomposeFrameworks).length > 0;
    const toggleConcept = (c: string) => {
        const cur: string[] = cfg?.selectedConcepts ?? [];
        const next = cur.includes(c) ? cur.filter(x => x !== c) : [...cur, c];
        patchConfig('decompose', { selectedConcepts: next });
    };
    // Select every sub-concept of one framework/domain, or clear them all when the
    // whole group is already selected. Selections in other groups are untouched.
    const groupAllSelected = (subs: string[]) =>
        subs.length > 0 && subs.every(c => (cfg?.selectedConcepts ?? []).includes(c));
    const toggleGroup = (subs: string[]) => {
        const cur: string[] = cfg?.selectedConcepts ?? [];
        const next = groupAllSelected(subs)
            ? cur.filter(c => !subs.includes(c))
            : [...cur, ...subs.filter(c => !cur.includes(c))];
        patchConfig('decompose', { selectedConcepts: next });
    };
    const runDecomposeMore = async (kind: 'concepts' | 'domains' | 'frameworks', domain?: string) => {
        const tag = kind === 'concepts' ? `concepts:${domain}` : kind;
        setDecomposeBusy(tag);
        try { await onDecomposeMore(kind, domain); }
        finally { setDecomposeBusy(null); }
    };
    const runPickConcept = async (c: string) => {
        setDecomposeBusy(`pick:${c}`);
        try { await onPickConcept(c); }
        finally { setDecomposeBusy(null); }
    };

    // ----- Menu data ---------------------------------------------------------
    const filter = (!armedSkill && menuOpen && chatInput.startsWith('/')) ? chatInput.slice(1).trim().toLowerCase() : '';
    const flatSkills = useMemo(() => SKILLS.filter(s => !filter || s.label.toLowerCase().includes(filter)), [filter]);

    const showAuto = !!auto && 'auto'.includes(filter);
    const pickAuto = (text = '') => { closeMenu(); onChatInput(text); auto?.setArmed(true); };
    // The request's row sits above the scaffolds, at index -1, so Enter on a bare "/"
    // still picks the first scaffold.
    const typedRequest = ask && menuOpen && !armedSkill ? plainRequest(chatInput, !!auto) : '';
    const askActive = !!ask && (hi === -1 || !!typedRequest);
    const pickAsk = () => {
        const text = chatInput.slice(1).trim();
        if (text) { ask?.send(text); return; }
        closeMenu(); onChatInput(''); ask?.setArmed(true);
    };

    // Option cascade for the armed scaffold (level 2).
    const cascade = useMemo<CascadeRow[] | null>(() => {
        if (!armedSkill || !cfg) return null;
        if (armedSkill === 'associate' || armedSkill === 'thinkOutsideBox') {
            return normalizeSeedSuggestions(skillOptions[armedSkill]).map(s => ({
                tag: s.tag, text: s.text, multi: false,
                selected: cfg.seed === s.text,
                pick: () => patchConfig(armedSkill, adoptSteerPatch('seed', s.text, cfg.seed !== s.text, SEED_STEER_KEYS)),
            }));
        }
        if (armedSkill === 'critique') {
            // Single-select: picking a framework replaces the selection (click the
            // selected one to clear it).
            return CRITIQUE_FRAMEWORKS.map(fw => ({
                tag: fw.name, text: fw.metrics.map(m => m.name).join(' · '), multi: false,
                selected: (cfg.selectedSets ?? []).includes(fw.id),
                pick: () => patchConfig('critique', { selectedSets: (cfg.selectedSets ?? []).includes(fw.id) ? [] : [fw.id] }),
            }));
        }
        if (armedSkill === 'frame') {
            // Mirror Associate/TOB: the framing cards and the inline text are ONE
            // field. Picking a card fills `refinement` with its problem statement
            // (toggle to clear); typing your own overwrites it. Selection is derived
            // from text equality, so editing the text auto-deselects the card.
            const opts: Array<{ type: string; framing: string }> = skillOptions.frame || [];
            const cur = (cfg.refinement ?? '').trim();
            return opts.map((o) => ({
                tag: FRAME_TYPE_LABELS[o.type] || o.type, text: o.framing, multi: false,
                selected: cur === (o.framing ?? '').trim(),
                pick: () => patchConfig('frame', adoptSteerPatch('refinement', o.framing, cur !== (o.framing ?? '').trim(), FRAME_STEER_KEYS)),
            }));
        }
        // decompose has its own grouped dropdown (theory + domain), not this cascade.
        return null;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [armedSkill, cfg, skillOptions, patchConfig]);

    const hasCascade = !!(cascade && cascade.length);

    const cascadeHint = useMemo(() => {
        if (!armedSkill) return '';
        if (armedSkill === 'decompose') return cfg?.activeConcept ? 'Select sub-concepts (multiple allowed)' : 'Pick a concept to break down';
        if (armedSkill === 'frame') return 'Pick a framing or write your own';
        if (armedSkill === 'critique') return 'Pick a framework, or type a focus';
        return 'Pick a direction, or type your own';
    }, [armedSkill, cfg]);

    // ----- Breadcrumb second token + run gating ------------------------------
    const secondToken = useMemo<string | null>(() => {
        if (!armedSkill || !cfg) return null;
        switch (armedSkill) {
            case 'frame': {
                // Show the framing type when the current text matches a suggested
                // card; a user-written framing carries no type token (like Associate).
                const t = (cfg.refinement ?? '').trim();
                if (!t) return null;
                const match = (skillOptions.frame || []).find((o: any) => (o.framing ?? '').trim() === t);
                return match ? (FRAME_TYPE_LABELS[match.type] || match.type) : null;
            }
            case 'decompose':
                return cfg.selectedConcepts?.length ? `${cfg.selectedConcepts.length} concept(s)` : (cfg.activeConcept || null);
            case 'critique': {
                if (cfg.freeformPrompt?.trim()) return 'focus';
                if (!cfg.selectedSets?.length) return null;
                return CRITIQUE_FRAMEWORKS.find(f => f.id === cfg.selectedSets[0])?.name ?? '1 framework';
            }
            case 'elaborate':
                return cfg.paperIds?.length ? `${cfg.paperIds.length} paper(s)` : null;
            case 'synthesize':
                return cfg.sourceItems?.length ? `${cfg.sourceItems.length} source(s)` : null;
            case 'associate':
            case 'thinkOutsideBox': {
                // Show the picked direction's tag once a seed is set; a written-own
                // seed shows a derived tag, matching frame/critique's second token.
                const s = (cfg.seed ?? '').trim();
                if (!s) return null;
                const match = normalizeSeedSuggestions(skillOptions[armedSkill]).find(o => o.text.trim() === s);
                return match ? match.tag : deriveSeedTag(s);
            }
            default:
                return null;
        }
    }, [armedSkill, cfg, skillOptions]);

    const canRun = useMemo(() => {
        if (!armedSkill || !cfg) return true;
        if (armedSkill === 'frame') return !!(cfg.refinement ?? '').trim();
        if (armedSkill === 'decompose') return !!cfg.selectedConcepts?.length;
        if (armedSkill === 'synthesize') return !!cfg.sourceItems?.length;
        return true;
    }, [armedSkill, cfg]);

    // ----- Effects -----------------------------------------------------------
    // When a scaffold with a cascade is armed and options exist, drop into the
    // options level so the tagged suggestions are immediately pickable.
    useEffect(() => {
        if (armedSkill && hasCascade) { setMenuOpen(true); setMenuLevel('options'); }
        else if (armedSkill) { setMenuOpen(false); }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [armedSkill, hasCascade]);

    // Reset search UI whenever the armed scaffold changes.
    useEffect(() => {
        setSearchOpen(false); setSearchQuery('');
        paperSearch.reset();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [armedSkill]);

    // Tour: open the paper search with the guide's query filled in (the user clicks
    // Search themselves). Declared after the reset effect so it wins on arm.
    useEffect(() => {
        if (armedSkill === 'elaborate' && elaborateGuide?.query) {
            setSearchOpen(true);
            setSearchQuery(elaborateGuide.query);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [armedSkill, elaborateGuide?.query]);

    // Auto-generate options the moment they're needed — no extra button:
    //  • frame: as soon as it's armed (grounds on the target/recent context)
    //  • decompose: once a passage is highlighted (focus captured)
    //  • associate/thinkOutsideBox: as soon as the scaffold is armed
    // The ref guards against re-firing (and StrictMode double-mount).
    const autoGenRef = useRef('');
    const autoGenArmedRef = useRef<FunctionType | null>(armedSkill);
    useEffect(() => {
        // Re-arming decompose clears its focus and extracted concepts, so the same
        // highlighted passage must be able to fire again (otherwise the guide spins
        // on "Finding key concepts…" forever). Keyed on the arming change, not every
        // run, so StrictMode's double-invoked effect still doesn't double-generate.
        // Frame is left alone: it deliberately keeps its framings across re-arm.
        if (autoGenArmedRef.current !== armedSkill) {
            autoGenArmedRef.current = armedSkill;
            if (armedSkill === 'decompose') autoGenRef.current = '';
        }
        // Re-runs when a generation ends, so a target picked meanwhile gets its turn.
        if (generating) return;
        let key = '';
        if (armedSkill === 'frame') {
            // Pre-generate on arm from the target/recent context. If framings already
            // exist, keep them — re-arming must not duplicate generation (mirrors
            // Associate/TOB, whose seeds persist across re-arm). The Regenerate
            // button is the explicit refresh.
            key = `frame|${targetId ?? ''}`;
            if (hasFrameOptions && autoGenRef.current === key) return;
        } else if (armedSkill === 'decompose') {
            if (!focusText || hasExtractedConcepts) return;
            key = `decompose|${focusText}`;
        } else if (armedSkill === 'associate' || armedSkill === 'thinkOutsideBox') {
            if (hasSeeds) return;
            key = `${armedSkill}|seed|${targetId ?? ''}`;
        } else return;
        if (autoGenRef.current === key) return;
        autoGenRef.current = key;
        runGenerate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [armedSkill, focusText, hasFrameOptions, hasExtractedConcepts, hasSeeds, targetId, generating]);

    const listLen = menuLevel === 'skills' ? flatSkills.length + (showAuto ? 1 : 0) : (cascade?.length ?? 0);
    useEffect(() => { if (hi >= listLen) setHi(Math.max(0, listLen - 1)); }, [listLen, hi]);

    const openSkillMenu = () => { setMenuLevel('skills'); setMenuOpen(true); setHi(0); };
    const closeMenu = () => setMenuOpen(false);

    const selectSkill = (key: FunctionType) => {
        onChatInput('');
        auto?.setArmed(false);
        ask?.setArmed(false);
        onSelectSkill(key);
    };

    const runGenerate = async () => {
        if (!armedSkill) return;
        setGenerating(true);
        try { await onGenerateOptions(armedSkill); }
        finally { setGenerating(false); }
    };

    // Regenerate the tagged directions (frame framings, associate/TOB seeds) into a
    // fresh set. The cascade footer button drives this.
    const canRegenerate = armedSkill === 'frame' || armedSkill === 'associate' || armedSkill === 'thinkOutsideBox';
    const runRegenerate = async () => {
        if (!armedSkill || !canRegenerate) return;
        setRegenerating(true);
        try { await onRegenerate(armedSkill); }
        finally { setRegenerating(false); }
    };

    // ----- Elaborate paper search (scroll pagination) ------------------------
    const doSearch = async () => {
        if (!searchQuery.trim()) return;
        const count = await paperSearch.search(searchQuery, 'relevance');
        // Study log: the query is the participant's steer, kept whether or not
        // anything from it is ultimately selected. (Inline search sorts by
        // relevance — there's no sort control in the composer.)
        if (count !== null) patchConfig('elaborate', recordSearchPatch(cfg, searchQuery.trim(), 'relevance', count));
    };
    const addPaper = (p: any) => {
        if ((cfg?.paperIds || []).includes(p.id)) return;
        patchConfig('elaborate', {
            paperIds: [...(cfg?.paperIds || []), p.id],
            paperObjects: [...(cfg?.paperObjects || []), p],
            ...attributePaperPatch(cfg, p.id, paperSearch.activeQuery()),
        });
        paperSearch.removeResult(p.id);
    };
    const removePaper = (id: string) => {
        patchConfig('elaborate', {
            paperIds: (cfg?.paperIds || []).filter((x: string) => x !== id),
            paperObjects: (cfg?.paperObjects || []).filter((p: any) => p.id !== id),
        });
    };

    // Scaffolds whose inline text is the primary parameter and whose cascade cards
    // are optional suggestions: associate/TOB (seed directions) and critique (framework
    // cards vs. a freeform focus). For these, while the user is typing their own text
    // the suggestion menu must not steal keyboard focus — no card is highlighted and
    // Enter sends the typed text instead of picking a card.
    const typingOwn = !!armedSkill
        && (armedSkill === 'associate' || armedSkill === 'thinkOutsideBox' || armedSkill === 'critique' || armedSkill === 'frame')
        && inputValue.trim() !== '';
    const menuKeyboard = menuOpen && (menuLevel === 'skills' || (menuLevel === 'options' && !typingOwn));

    // ----- Keyboard ----------------------------------------------------------
    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (!menuOpen && !armedSkill && e.key === '/' && chatInput === '') { openSkillMenu(); return; }
        if (inEditor && e.key === 'Escape' && !(menuOpen && menuLevel === 'options')) {
            e.preventDefault();
            onExit?.(!armedSkill && chatInput.length > 1 ? chatInput : '');
            return;
        }
        if (inEditor && !armedSkill && e.key === 'Backspace' && chatInput === '/') { e.preventDefault(); onExit?.(''); return; }
        if (menuOpen && e.key === 'Escape') { e.preventDefault(); closeMenu(); return; }
        if (menuKeyboard) {
            if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(listLen - 1, h + 1)); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(ask && menuLevel === 'skills' ? -1 : 0, h - 1)); return; }
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (menuLevel === 'skills') { if (askActive) { pickAsk(); textareaRef.current?.focus(); return; } const s = flatSkills[hi]; if (s) selectSkill(s.key); else if (showAuto) pickAuto(); }
                else if (cascade) { const row = cascade[hi]; if (row) { row.pick(); if (!row.multi && !row.keepOpen) closeMenu(); } }
                return;
            }
            if (e.key === 'Backspace' && chatInput === '/') { closeMenu(); }
        }
        if (!menuKeyboard && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
    };

    const handleSend = () => {
        if (busy) return;
        if (ask && (ask.armed || typedRequest)) { ask.send(typedRequest || chatInput.trim()); return; }
        // Panel-free: a target-first scaffold that isn't ready just no-ops; the
        // guidance row tells the user what to do next.
        if (armedSkill && PANEL_REQUIRED.has(armedSkill) && !canRun) return;
        onSend();
    };

    const onTextareaChange = (v: string) => {
        // "/auto <idea>" typed (or pasted) in one go.
        const inlineAuto = auto && !armedSkill ? v.match(/^\/auto\s+([\s\S]*)$/i) : null;
        if (inlineAuto) { pickAuto(inlineAuto[1]); return; }
        if (menuOpen && !armedSkill) {
            if (!v.startsWith('/')) { if (inEditor) { onExit?.(v); return; } closeMenu(); onChatInput(v); return; }
            onChatInput(v); setHi(0); return;
        }
        setInputValue(v);
    };

    // ----- Render ------------------------------------------------------------
    const armed = armedSkill ? skillByKey[armedSkill] : null;
    const cannotRun = !!(armedSkill && PANEL_REQUIRED.has(armedSkill) && !canRun);
    const sendDisabled = busy || (!armedSkill && !chatInput.trim() && !(auto?.armed && (targetSnippet || !noConversation))) || cannotRun;
    const selectedPapers: any[] = cfg?.paperObjects || [];

    return (
        <div className="slash-composer">
            {/* Scaffold picker (level 1) */}
            {menuOpen && menuLevel === 'skills' && (
                <ScaffoldPickerMenu
                    flatSkills={flatSkills} highlightIndex={hi} onHighlight={setHi} onPick={selectSkill} filter={filter}
                    onPickAuto={showAuto ? () => { pickAuto(); textareaRef.current?.focus(); } : undefined}
                    ask={ask && { active: askActive, text: chatInput.slice(1).trim(), onHighlight: () => setHi(-1), onPick: () => { pickAsk(); textareaRef.current?.focus(); } }}
                />
            )}

            {/* Option cascade (level 2) */}
            {menuOpen && menuLevel === 'options' && hasCascade && (
                <div className="slash-menu" ref={menuRef} style={{ '--accent': accent } as CSSProperties}>
                    <div className="slash-menu-hint">{armed?.label} — {cascadeHint}</div>
                    {cascade!.map((row, i) => (
                        <button
                            key={i}
                            className={`slash-menu-item option${i === hi && !typingOwn ? ' active' : ''}${row.selected ? ' selected' : ''}`}
                            style={{ '--fn-color': accent } as CSSProperties}
                            onMouseEnter={() => setHi(i)}
                            onClick={() => { row.pick(); if (!row.multi && !row.keepOpen) closeMenu(); }}
                        >
                            {row.tag && <span className="slash-menu-tag">{row.tag}</span>}
                            <span className="slash-menu-desc">{row.text}</span>
                        </button>
                    ))}
                    {canRegenerate && (
                        <button className="slash-menu-regen" onClick={runRegenerate} disabled={regenerating || generating}>
                            {regenerating
                                ? <><Loader2 size={12} className="spin" /> Regenerating…</>
                                : <><RefreshCw size={12} /> Regenerate suggestions</>}
                        </button>
                    )}
                </div>
            )}

            {/* Elaborate: inline paper search dropdown (scroll pagination) */}
            {armedSkill === 'elaborate' && searchOpen && (
                <div className="slash-menu slash-search" style={{ '--accent': accent } as CSSProperties}>
                    <div className="slash-search-row">
                        <input
                            className="input-sm"
                            placeholder="Search papers…"
                            value={searchQuery}
                            autoFocus
                            onChange={e => setSearchQuery(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
                                if (e.key === 'Escape') { e.preventDefault(); setSearchOpen(false); textareaRef.current?.focus(); }
                            }}
                        />
                        <button className={`btn-sm${elaborateGuide && searchResults.length === 0 && !isSearching ? ' tour-pulse' : ''}`} onClick={doSearch} disabled={isSearching}>
                            {isSearching ? <Loader2 size={12} className="spin" /> : <Search size={12} />}
                        </button>
                    </div>
                    <div className="slash-search-results" ref={paperSearch.listRef} onScroll={paperSearch.onScroll}>
                        {searchResults.map(r => (
                            <button key={r.id} className="slash-menu-item option" onClick={() => addPaper(r)}>
                                <span className="slash-menu-desc">
                                    <strong>{r.title}</strong><br />
                                    {r.authors?.[0]} {r.year && `(${r.year})`} · {r.cited_by_count || 0} citations
                                    {r.venue && <><br /><em className="slash-result-venue">{r.venue}</em></>}
                                    {r.url &&<> · <a href={r.url} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}><ExternalLink size={10} /> link</a></>}
                                </span>
                            </button>
                        ))}
                        {isLoadingMore && <div className="slash-menu-empty"><Loader2 size={12} className="spin" /> Loading more…</div>}
                        {!isSearching && !isLoadingMore && searchResults.length > 0 && !hasMore && <div className="slash-menu-empty">No more results</div>}
                        {!isSearching && searchResults.length === 0 && <div className="slash-menu-empty">Search to attach reference papers.</div>}
                    </div>
                </div>
            )}

            {/* Decompose: grouped sub-concept picker (theory + domain), panel-free */}
            {armedSkill === 'decompose' && (hasExtractedConcepts || decomposeActive) && (
                <div className="slash-menu slash-decompose" style={{ '--accent': accent } as CSSProperties}>
                    {!decomposeActive ? (
                        <>
                            <div className="slash-menu-hint">Pick a concept to break down</div>
                            {(cfg.extractedConcepts || []).map((c: string) => (
                                <button key={c} className="slash-menu-item option" onClick={() => runPickConcept(c)} disabled={!!decomposeBusy}>
                                    <span className="slash-menu-desc">
                                        {c}{decomposeBusy === `pick:${c}` && <> <Loader2 size={11} className="spin" /></>}
                                    </span>
                                </button>
                            ))}
                        </>
                    ) : (
                        <>
                            <div className="slash-menu-hint">{cfg.activeConcept} — select sub-concepts</div>
                            {!hasDecomposeGroups && (
                                <div className="slash-menu-empty"><Loader2 size={12} className="spin" /> Breaking down “{cfg.activeConcept}”…</div>
                            )}

                            {/* Theory concepts */}
                            {hasDecomposeGroups && (
                                <div className="slash-group-head">
                                    <span className="slash-group-title"><BookOpen size={11} /> Theory concepts</span>
                                    <button className="slash-more-btn" onClick={() => runDecomposeMore('frameworks')} disabled={!!decomposeBusy}>
                                        {decomposeBusy === 'frameworks' ? <Loader2 size={11} className="spin" /> : '+ More'}
                                    </button>
                                </div>
                            )}
                            {Object.entries(decomposeFrameworks).map(([fw, subs]) => (
                                <div key={fw} className="slash-group">
                                    <div className="slash-group-sub">
                                        <span>{fw}</span>
                                        <span className="slash-group-actions">
                                            <button className="slash-more-btn small" onClick={() => toggleGroup(subs)}>
                                                {groupAllSelected(subs) ? 'Clear' : 'Select all'}
                                            </button>
                                        </span>
                                    </div>
                                    <div className="slash-chip-row">
                                        {subs.map(c => (
                                            <button key={c} className={`slash-concept-chip${(cfg.selectedConcepts || []).includes(c) ? ' selected' : ''}`} onClick={() => toggleConcept(c)}>{c}</button>
                                        ))}
                                    </div>
                                </div>
                            ))}
                            {hasDecomposeGroups && Object.keys(decomposeFrameworks).length === 0 && (
                                <div className="slash-group"><div className="slash-empty-note">No well-known frameworks found.</div></div>
                            )}

                            {/* Domain concepts */}
                            {hasDecomposeGroups && (
                                <div className="slash-group-head">
                                    <span className="slash-group-title">Domain concepts</span>
                                    <button className="slash-more-btn" onClick={() => runDecomposeMore('domains')} disabled={!!decomposeBusy}>
                                        {decomposeBusy === 'domains' ? <Loader2 size={11} className="spin" /> : '+ More domains'}
                                    </button>
                                </div>
                            )}
                            {Object.entries(decomposeDomains).map(([dom, subs]) => (
                                <div key={dom} className="slash-group">
                                    <div className="slash-group-sub">
                                        <span>{dom}</span>
                                        <span className="slash-group-actions">
                                            <button className="slash-more-btn small" onClick={() => toggleGroup(subs)}>
                                                {groupAllSelected(subs) ? 'Clear' : 'Select all'}
                                            </button>
                                            <button className="slash-more-btn small" onClick={() => runDecomposeMore('concepts', dom)} disabled={!!decomposeBusy}>
                                                {decomposeBusy === `concepts:${dom}` ? <Loader2 size={11} className="spin" /> : '+ More'}
                                            </button>
                                        </span>
                                    </div>
                                    <div className="slash-chip-row">
                                        {subs.map(c => (
                                            <button key={c} className={`slash-concept-chip${(cfg.selectedConcepts || []).includes(c) ? ' selected' : ''}`} onClick={() => toggleConcept(c)}>{c}</button>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </>
                    )}
                </div>
            )}

            {/* Breadcrumb (shows when a scaffold is armed and/or a message is targeted) */}
            {/* In the editor the passage is already highlighted in the text, so its chip
                waits until a scaffold is picked. */}
            {(armed || auto?.armed || ask?.armed || (targetSnippet && (!inEditor || typedRequest))) && (
                <div className="slash-breadcrumb" style={{ '--accent': accent } as CSSProperties}>
                    {ask?.armed && (
                        <>
                            <span className="slash-token slash-token-root">/</span>
                            <span className="slash-token slash-token-skill">Ask AI</span>
                            <button className="slash-token-btn" title="Back to the menu" onClick={() => {
                                ask.setArmed(false);
                                onChatInput('/'); openSkillMenu(); textareaRef.current?.focus();
                            }}>
                                <X size={12} />
                            </button>
                        </>
                    )}
                    {auto?.armed && !armed && (
                        <>
                            <span className="slash-token slash-token-root">/</span>
                            <span className="auto-mode-toggle" role="group" aria-label="Who makes the picks">
                                {([['auto', 'Auto', 'The AI makes every pick'], ['guided', 'Guided', 'The AI chooses the moves, you make the picks']] as const).map(([mode, label, hint]) => (
                                    <button key={mode} type="button" aria-pressed={auto.mode === mode} title={hint} onClick={() => auto.setMode(mode)}>{label}</button>
                                ))}
                            </span>
                            <button className="slash-token-btn" title="Clear auto mode" onClick={() => {
                                auto.setArmed(false);
                                if (inEditor) { onChatInput('/'); openSkillMenu(); textareaRef.current?.focus(); }
                            }}>
                                <X size={12} />
                            </button>
                        </>
                    )}
                    {armed && (
                        <>
                            <span className="slash-token slash-token-root">/</span>
                            <span className="slash-token slash-token-skill">{armed.label}</span>
                            {secondToken && (
                                <><span className="slash-token-sep">/</span><span className="slash-token slash-token-opt">{secondToken}</span></>
                            )}
                            <button className="slash-token-btn" title="Clear scaffold" onClick={() => {
                                onClearSkill();
                                if (inEditor) { onChatInput('/'); openSkillMenu(); } else closeMenu();
                            }}>
                                <X size={12} />
                            </button>
                        </>
                    )}
                    {targetSnippet && (
                        <span className="slash-token slash-token-target" title={targetSnippet}>
                            <Crosshair size={11} />
                            Target: “{targetSnippet.length > 24 ? targetSnippet.slice(0, 24) + '…' : targetSnippet}”
                            <button className="slash-token-btn" title="Clear target" onClick={onClearTarget}>
                                <X size={11} />
                            </button>
                        </span>
                    )}
                    {inEditor && (
                        <button
                            type="button"
                            className="slash-run"
                            onClick={handleSend}
                            disabled={sendDisabled}
                            title={cannotRun ? 'Complete the scaffold’s target step first' : 'Run (Enter)'}
                        >
                            <Play size={12} /> Run
                        </button>
                    )}
                </div>
            )}

            {/* Guidance / target actions (panel-free) */}
            {armed && needsFocus && !(tourActive && armedSkill === 'decompose') && (
                <div className="slash-guide" style={{ '--accent': accent } as CSSProperties}>
                    <Highlighter size={12} /> Highlight a passage in {inEditor ? 'the document' : 'a message'} to {armed.label.toLowerCase()}.
                </div>
            )}
            {/* Tour: step-by-step pointers through Decompose (highlight → concept → sub-concepts → send). */}
            {armedSkill === 'decompose' && tourActive && !(!needsFocus && (needsGenerate || generating)) && (
                <div className="slash-guide" style={{ '--accent': accent, display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' } as CSSProperties}>
                    {needsFocus ? <Highlighter size={12} style={{ flexShrink: 0 }} /> : <Check size={12} style={{ flexShrink: 0 }} />}
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {needsFocus
                            ? (decomposeGuide
                                ? `Highlight a broad term in your idea above, or use “${decomposeGuide}”.`
                                : 'Highlight a broad term in your idea above, like a big umbrella word.')
                            : !decomposeActive
                                ? 'Pick the concept you want to break down.'
                                : !hasDecomposeGroups
                                    ? 'Breaking it down into sharper parts…'
                                    : (cfg?.selectedConcepts?.length ?? 0) > 0
                                        ? 'Nice. Press send to run Decompose.'
                                        : 'Select one or more sub-concepts (or Select all), then press send.'}
                    </span>
                    {needsFocus && decomposeGuide && (
                        <button
                            className="btn-sm tour-pulse"
                            style={{ flexShrink: 0, marginLeft: 'auto' }}
                            onClick={() => patchConfig('decompose', { focus: decomposeGuide })}
                        >
                            Use “{decomposeGuide.length > 24 ? decomposeGuide.slice(0, 24) + '…' : decomposeGuide}”
                        </button>
                    )}
                </div>
            )}
            {armed && (armedSkill === 'frame' || armedSkill === 'decompose') && !needsFocus && (needsGenerate || generating) && (
                <div className="slash-guide" style={{ '--accent': accent } as CSSProperties}>
                    {focusText && !inEditor && (
                        <span className="slash-guide-snippet" title={focusText}>“{focusText.length > 80 ? focusText.slice(0, 80) + '…' : focusText}”</span>
                    )}
                    <span className="slash-guide-status">
                        <Loader2 size={12} className="spin" /> {armedSkill === 'frame' ? 'Generating framings…' : 'Finding key concepts…'}
                    </span>
                </div>
            )}
            {armedSkill === 'critique' && tourActive && (
                <div className="slash-guide" style={{ '--accent': accent, display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' } as CSSProperties}>
                    <Check size={12} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {(cfg?.selectedSets?.length || cfg?.freeformPrompt?.trim())
                            ? 'Nice. Press send to run Critique.'
                            : 'Pick a framework above, or type a focus, then press send.'}
                    </span>
                </div>
            )}
            {armedSkill === 'synthesize' && tourActive && (
                <div className="slash-guide" style={{ '--accent': accent, display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' } as CSSProperties}>
                    <Check size={12} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {(cfg?.sourceItems?.length ?? 0) >= 2
                            ? 'Nice. Press send to merge them into one idea.'
                            : (cfg?.sourceItems?.length ?? 0) === 1
                                ? 'Select one more result to synthesize with it.'
                                : 'Click the pulsing Select to synthesize on two or more results.'}
                    </span>
                </div>
            )}
            {armedSkill === 'synthesize' && !tourActive && !cfg?.sourceItems?.length && (
                <div className="slash-guide" style={{ '--accent': accent } as CSSProperties}>
                    <Check size={12} /> {inEditor
                        ? 'Hover over paragraphs and click Select to add them as sources.'
                        : 'Use “Select to synthesize” on messages to add sources.'}
                </div>
            )}
            {seedLoading && (
                <div className="slash-guide" style={{ '--accent': accent } as CSSProperties}>
                    <span className="slash-guide-status"><Loader2 size={12} className="spin" /> Generating directions…</span>
                </div>
            )}

            {armedSkill === 'elaborate' && elaborateGuide && (
                <div className="slash-guide" style={{ '--accent': accent, display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' } as CSSProperties}>
                    <Check size={12} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {selectedPapers.length > 0
                            ? 'Nice pick. Press send to run Elaborate.'
                            : searchResults.length > 0
                                ? 'Pick the most relevant article from the results.'
                                : 'Click Search, then pick a relevant article. A motivation is added below.'}
                    </span>
                </div>
            )}

            {/* Elaborate: selected papers + search toggle */}
            {armedSkill === 'elaborate' && (
                <div className="slash-extras">
                    {selectedPapers.map(p => (
                        <span key={p.id} className="slash-paper-chip">
                            {p.title?.slice(0, 40)}{p.title?.length > 40 ? '…' : ''}
                            <button onClick={() => removePaper(p.id)}><X size={10} /></button>
                        </span>
                    ))}
                    <button className="slash-extra-btn" onClick={() => setSearchOpen(o => !o)}>
                        <Search size={12} /> {searchOpen ? 'Close search' : 'Search papers'}
                    </button>
                </div>
            )}

            <div className="slash-input-row">
                <textarea
                    ref={textareaRef}
                    className="slash-textarea"
                    value={inputValue}
                    onChange={e => onTextareaChange(e.target.value)}
                    onKeyDown={onKeyDown}
                    aria-label={inEditor ? 'Scaffold' : undefined}
                    placeholder={armedSkill
                        ? (inEditor ? editorPlaceholder(armedSkill) : INLINE_PLACEHOLDER[armedSkill] || 'Type…')
                        : ask?.armed ? 'What should be written here?'
                        : auto?.armed ? (targetSnippet ? `Add a direction, or leave blank to develop ${inEditor ? 'the highlighted passage' : 'the target'}…`
                            : noConversation ? 'Describe the idea to develop…' : 'Describe the idea to develop, or leave blank to use this ' + (inEditor ? 'document…' : 'conversation…'))
                        : (noConversation ? 'Type a message to start…' : 'Type a message, or “/” for a scaffold…')}
                    disabled={busy}
                    rows={1}
                />
                {!inEditor && <button
                    className="slash-send"
                    onClick={handleSend}
                    disabled={sendDisabled}
                    style={{ background: sendDisabled ? '#94a3b8' : accent }}
                    title={cannotRun ? 'Complete the scaffold’s target step first' : 'Send'}
                >
                    <Send size={18} />
                </button>}
            </div>
        </div>
    );
}
