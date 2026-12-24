import { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import type { CSSProperties } from 'react';
import { Send, MessageSquare, X, Crosshair, Plus, Highlighter, Loader2, HelpCircle, Trash2, FileText, Download, RotateCcw, Lightbulb, ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { TutorialView } from './TutorialView';
import { paragraphEnds, paragraphDelay, longRunEnd } from '../services/paragraphReveal';
import { streamIntro, parseIntro, INTRO_SEEN_KEY, TOUR_TAB_KEY, type IntroTurn } from '../services/introStream';
import { HeaderMenu, HeaderMenuItem } from './HeaderMenu';
import { EXAMPLE_IDEAS, exampleToPlainText, exampleToHtml, type ExampleIdea } from '../data/exampleIdeas';
import { v4 as uuidv4 } from 'uuid';
import { ChatMessageItem, liveRevealIds, type ChatMessage, type ChatMessageActions } from './ChatMessageItem';
import { useEditorStore } from '../store/useEditorStore';
import { citeLinksFromHtml, mergeReferences, transformCitations, markdownToHtml, stripLegacyRefsBlocks, filterCitedReferences, visibleText } from '../utils';
import type { RefEntry, FunctionType, AnnotationConfig, SynthSource } from '../types';
import { metricsForSets, CRITIQUE_FRAMEWORKS } from '../types';
import { SKILLS, skillByKey } from '../skills';
import { ScaffoldConfig, normalizeSeedSuggestions } from './scaffoldConfig';
import { ScaffoldSlashComposer } from './ScaffoldSlashComposer';
import { ScaffoldPickerMenu } from './ScaffoldPickerMenu';
import { useUiStore } from '../store/useUiStore';
import { apiFetch, runAgentOperation } from '../services/api';
import { purgeSession, recordSessionTurns } from '../services/session';
import { logUserInput, logOutputRender, logFinalContent, downloadLogs } from '../services/logger';

// When no message is explicitly targeted, a scaffold grounds on the last few
// conversation turns (both sides) instead of the static editor document, so it
// builds on what was just discussed.
const RECENT_CONTEXT_MESSAGES = 6;
// Placeholder title for a fresh conversation; replaced by an auto-generated title
// once TITLE_AFTER_EXCHANGES replies have come back (a title the user typed is
// never overwritten).
const NEW_CHAT_TITLE = 'New chat';
const TITLE_AFTER_EXCHANGES = 3;
// How many recent turns each plain-chat message carries so the backend can rebuild
// its in-memory conversation after a server restart.
const PRIOR_TURNS_FOR_BACKEND = 20;
// Hide the editor entrances (header "Editor" button and per-message "Add to editor")
// so chat participants stay in the chat interface.
const SHOW_EDITOR_ENTRANCE = false;

const FRAME_TYPE_LABELS: Record<string, string> = {
    gap: 'Gap', tension: 'Tension', anomaly: 'Anomaly', design: 'Design Problem',
};

// Summarize what the user selected on a scaffold's options — or the direct text
// they typed/edited into them — for the two-part message bubble
// ([scaffold] [selection]). Reads the same config fields the composer writes to,
// so a picked suggestion card and a hand-written steer both surface here.
function scaffoldSelection(key: FunctionType, cfg: any, frameOptions: any[] = []): string {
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

// Default config for a freshly-armed skill (mirrors the annotation store's
// defaultConfig so the editor and chat start scaffolds from the same state).
function defaultSkillConfig(type: FunctionType): AnnotationConfig {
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

// Chat history is stored per tab so each idea keeps its own conversation,
// matching the backend session memory (keyed by tab id). Switching tabs swaps
// the visible transcript instead of sharing one global thread.
const historyKey = (tabId: string | null | undefined) => `baselineChatHistory:${tabId || ''}`;

function loadHistory(tabId: string | null | undefined): ChatMessage[] {
    if (!tabId) return [];
    const saved = localStorage.getItem(historyKey(tabId));
    if (!saved) return [];
    try {
        return JSON.parse(saved);
    } catch {
        return [];
    }
}

export function BaselineChat() {
    // The header switch turns the scaffolding skills on or off in place: same URL,
    // same conversation. `isBaseline` = switched off (plain AI chat).
    const scaffoldsEnabled = useUiStore((state) => state.scaffoldsEnabled);
    const setScaffoldsEnabled = useUiStore((state) => state.setScaffoldsEnabled);
    const isBaseline = !scaffoldsEnabled;
    const navigate = useNavigate();
    const activeTabId = useEditorStore((state) => state.activeTabId);
    const activeTab = useEditorStore((state) => state.tabs.find(t => t.id === state.activeTabId));
    // Conversations reuse editor tabs (chat history is already keyed per-tab).
    const tabs = useEditorStore((state) => state.tabs);
    const addTab = useEditorStore((state) => state.addTab);
    const setActiveTab = useEditorStore((state) => state.setActiveTab);
    const closeTab = useEditorStore((state) => state.closeTab);
    const updateTabContent = useEditorStore((state) => state.updateTabContent);
    const updateTabReferences = useEditorStore((state) => state.updateTabReferences);
    // Conversation list excludes the tutorial tab.
    const conversations = tabs.filter((t) => !t.isTutorial);
    // Inline-rename state for a conversation title.
    const [showTutorial, setShowTutorial] = useState(false);
    const [renamingId, setRenamingId] = useState<string | null>(null);
    const [renameValue, setRenameValue] = useState('');

    const createConversation = () => {
        const id = uuidv4();
        addTab({ id, title: NEW_CHAT_TITLE, content: '', historyCursor: null });
        setActiveTab(id);
    };
    // Load a ready-made example idea into a fresh conversation (tool-learning phase),
    // seeded as a single user message — reads as the participant's own idea, enables the
    // scaffold chips, and fires no AI call. Written to the tab's history key BEFORE the
    // switch so the tab-change load effect reads it back instead of overwriting it.
    // Loading an example also starts the tour guide in that conversation, so the idea gets
    // a reply (the guide reacts to it and suggests a first move). Picked up by an effect
    // further down once the new tab's history has loaded.
    const exampleTourRef = useRef<string | null>(null);
    // Without the tour (baseline chat) the example idea is sent to the real assistant
    // instead, once the new conversation is active, so it still gets a reply.
    const exampleSendRef = useRef<{ id: string; text: string } | null>(null);
    const loadExample = (e: ExampleIdea) => {
        const id = uuidv4();
        if (tourEnabled) {
            exampleTourRef.current = id;
            const msg: ChatMessage = {
                id: Date.now().toString(),
                role: 'user',
                content: exampleToPlainText(e),
            };
            localStorage.setItem(historyKey(id), JSON.stringify([msg]));
        } else {
            exampleSendRef.current = { id, text: exampleToPlainText(e) };
        }
        // Seed the shared idea-node body too, not just the visible chat message:
        // baseline_chat and every scaffold ground on nodeContent.description
        // (targetContent → activeTab.content). Without this the backend sees an
        // empty idea and asks the user to restate it when they say "revise it".
        addTab({ id, title: e.title, content: exampleToHtml(e), historyCursor: null });
        setActiveTab(id);
    };
    const deleteConversation = async (id: string) => {
        if (conversations.length <= 1) return; // never remove the last conversation
        localStorage.removeItem(historyKey(id));
        closeTab(id);
        await purgeSession(id);
    };
    const commitRename = (id: string) => {
        const tab = tabs.find((t) => t.id === id);
        const next = renameValue.trim();
        if (tab && next) updateTabContent(id, tab.content, next);
        setRenamingId(null);
    };

    // Editor-less chat has no DocumentEditor to seed the first tab, so ensure at
    // least one conversation exists once the store has hydrated.
    useEffect(() => {
        if (!useEditorStore.persist.hasHydrated()) return;
        if (conversations.length === 0) createConversation();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conversations.length]);

    // Which tab the in-state chatHistory belongs to. On a tab switch the transcript is
    // swapped during render (below), so no effect ever sees the new activeTabId paired
    // with the previous tab's messages — which used to let the save effect write the
    // old transcript over a freshly seeded example or a new chat.
    const [historyTabId, setHistoryTabId] = useState<string | null | undefined>(activeTabId);
    const [chatHistory, setChatHistory] = useState<ChatMessage[]>(() => loadHistory(activeTabId));
    // Tab whose transcript is in `chatHistory` right now, readable from async callbacks.
    const historyTabRef = useRef(historyTabId);
    if (historyTabId !== activeTabId) {
        // Flush the outgoing tab first: while a reply loads, saves are debounced, so a
        // quick switch would otherwise drop the just-sent message. Skip a tab that was
        // just deleted so it isn't resurrected.
        if (historyTabId && tabs.some(t => t.id === historyTabId)) {
            try { localStorage.setItem(historyKey(historyTabId), JSON.stringify(chatHistory)); } catch { /* full storage: keep going */ }
        }
        setHistoryTabId(activeTabId);
        setChatHistory(loadHistory(activeTabId));
    }
    historyTabRef.current = activeTabId;
    // A history setter bound to one tab. While that tab is shown it updates state as
    // usual; once the user has switched away, it applies the update to that tab's
    // stored transcript instead, so in-flight replies land in their own conversation.
    // Tab of the most recent in-flight reply; its waiting indicator only shows there.
    const replyTabRef = useRef<string | null | undefined>(null);
    const historyWriter = (tab: string | null | undefined) =>
        (update: React.SetStateAction<ChatMessage[]>) => {
            if (historyTabRef.current === tab) { setChatHistory(update); return; }
            if (!tab || !useEditorStore.getState().tabs.some(t => t.id === tab)) return;
            const prev = loadHistory(tab);
            const next = typeof update === 'function' ? update(prev) : update;
            try { localStorage.setItem(historyKey(tab), JSON.stringify(next)); } catch { /* full storage */ }
        };

    const [chatInput, setChatInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [addedId, setAddedId] = useState<string | null>(null);
    const [isBackendWaiting, setIsBackendWaiting] = useState(false);
    // Fine-grained step text shown in the loading indicator (e.g. "Searching
    // literature…", "Using Frame…"). Empty falls back to plain bouncing dots.
    const [statusText, setStatusText] = useState('');
    // Armed skills steer the NEXT send. ONE armed skill → single-scaffold behavior
    // (config via the gear popover). TWO OR MORE → the sequence flow: the backend
    // plans an ordered pipeline the user previews/approves. Arming persists until
    // re-clicked. Empty = plain chat.
    //
    // Arming is single-select: a new pick replaces the previous one. Empty = plain chat.
    const [armedSkills, setArmedSkills] = useState<FunctionType[]>([]);
    const armedSkill = armedSkills.length === 1 ? armedSkills[0] : null;
    // Mirror of armedSkills so async callbacks (e.g. after awaiting option
    // pre-generation) can read the latest arming without a stale closure.
    const armedSkillsRef = useRef<FunctionType[]>(armedSkills);
    useEffect(() => { armedSkillsRef.current = armedSkills; }, [armedSkills]);
    const [popoverSkill, setPopoverSkill] = useState<FunctionType | null>(null);
    const [skillConfigs, setSkillConfigs] = useState<Record<string, AnnotationConfig>>({});
    const [skillOptions, setSkillOptions] = useState<Record<string, any>>({});
    // Detected theoretical taxonomies for decompose (framework name -> subtypes),
    // fetched in parallel during pre-gen. Mirrors the editor's annotation.theoreticalFrameworks.
    const [skillTheories, setSkillTheories] = useState<Record<string, Record<string, string[]>>>({});
    // The prior message the armed skill operates on (default: whole conversation).
    const [targetMessageId, setTargetMessageId] = useState<string | null>(null);

    // Scaffold state is per-conversation: it references that tab's messages (e.g.
    // synthesize's sourceItems are message ids). Reset it on a tab switch, swapped
    // during render like the transcript, so a selection made in one tab never
    // leaks into another where its messages aren't visible to deselect.
    const [scaffoldTabId, setScaffoldTabId] = useState<string | null | undefined>(activeTabId);
    if (scaffoldTabId !== activeTabId) {
        setScaffoldTabId(activeTabId);
        armedSkillsRef.current = [];
        setArmedSkills([]);
        setPopoverSkill(null);
        setSkillConfigs({});
        setSkillOptions({});
        setSkillTheories({});
        setTargetMessageId(null);
    }
    // Async option generation (frame framings, decompose concepts, associate/TOB
    // seeds) must not land in a different tab than the one it was started in.
    // Capture the tab before awaiting, then check `isStaleTab(tab)` after.
    const currentTabRef = useRef(activeTabId);
    currentTabRef.current = activeTabId;
    const isStaleTab = (tab: string | null | undefined) => currentTabRef.current !== tab;
    // Frame framings and associate/TOB seeds are grounded on the "Use as target"
    // message, so a result that arrives after the target changed is stale too.
    const currentTargetRef = useRef(targetMessageId);
    currentTargetRef.current = targetMessageId;
    const isStaleTarget = (target: string | null) => currentTargetRef.current !== target;
    // Changing the target invalidates those target-grounded suggestions, and any
    // pick taken from them. The composer then regenerates for the new target
    // (its auto-generate key includes the target id).
    const prevTargetRef = useRef(targetMessageId);
    useEffect(() => {
        if (prevTargetRef.current === targetMessageId) return;
        prevTargetRef.current = targetMessageId;
        const TARGET_GROUNDED: FunctionType[] = ['frame', 'associate', 'thinkOutsideBox'];
        setSkillOptions(prev => {
            const n = { ...prev };
            for (const k of TARGET_GROUNDED) delete n[k];
            return n;
        });
        setSkillConfigs(prev => {
            const n = { ...prev };
            const framings = new Set(((skillOptions['frame'] || []) as any[]).map(o => (o?.framing ?? '').trim()));
            const fr = n['frame'] as any;
            if (fr?.refinement && framings.has(fr.refinement.trim())) n['frame'] = { ...fr, refinement: '' };
            for (const k of ['associate', 'thinkOutsideBox'] as FunctionType[]) {
                const c = n[k] as any;
                const seeds = new Set(normalizeSeedSuggestions(skillOptions[k]).map(s => s.text.trim()));
                if (c?.seed && seeds.has(c.seed.trim())) n[k] = { ...c, seed: '' };
            }
            return n;
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [targetMessageId]);

    // Loading state for the guided frame/decompose option generation (step 2).
    const [guideLoading, setGuideLoading] = useState(false);
    // The tour guide streams its own replies (not through isLoading), so the composer
    // also treats a guide reply in flight as busy.
    const [guideBusy, setGuideBusy] = useState(false);
    const busy = isLoading || guideBusy;

    // Scaffolds are invoked only via the "/" slash composer (the chip UI is retired).
    const slashMode = !isBaseline;

    // Chips mode also invokes scaffolds via "/", but only as a picker: choosing one
    // arms it and opens the config panel exactly like the old chip click (armSkill).
    // None of the slash-mode "terminal" behavior (breadcrumb, inline text, cascade).
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pickerHi, setPickerHi] = useState(0);
    const pickerFilter = pickerOpen && chatInput.startsWith('/') ? chatInput.slice(1).toLowerCase() : '';
    const pickerSkills = useMemo(() => SKILLS.filter(s => !pickerFilter || s.label.toLowerCase().includes(pickerFilter)), [pickerFilter]);
    const pickScaffold = (key: FunctionType) => {
        setPickerOpen(false);
        setChatInput('');
        armSkill(key);
    };
    // Keydown for the chips-mode composer: "/" opens the picker (empty input),
    // arrows/Enter/Esc drive it while open, otherwise Enter sends.
    const onChipComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (!isBaseline && !pickerOpen && !noConversation && e.key === '/' && chatInput === '') {
            setPickerOpen(true); setPickerHi(0);
            return; // let the "/" land so it reads as the filter prefix
        }
        if (pickerOpen) {
            if (e.key === 'ArrowDown') { e.preventDefault(); setPickerHi(h => Math.min(pickerSkills.length - 1, h + 1)); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); setPickerHi(h => Math.max(0, h - 1)); return; }
            if (e.key === 'Escape') { e.preventDefault(); setPickerOpen(false); setChatInput(''); return; }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const s = pickerSkills[pickerHi]; if (s) pickScaffold(s.key); return; }
            if (e.key === 'Backspace' && chatInput === '/') { setPickerOpen(false); }
        }
        if (!pickerOpen && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
    };
    const onChipComposerChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        handleTextareaChange(e);
        if (pickerOpen) {
            if (!e.target.value.startsWith('/')) setPickerOpen(false);
            else setPickerHi(0);
        }
    };

    // Loading indicator body: show the fine-grained step text when we have one,
    // otherwise fall back to the three bouncing dots. Shared by the placeholder
    // bubble and the inter-block waiting bubble so they stay in sync.
    const loadingIndicator = statusText ? (
        <div className="chat-status">
            <span className="chat-status-pulse" />
            <span>{statusText}</span>
        </div>
    ) : (
        <>
            <div className="typing-dot" />
            <div className="typing-dot" />
            <div className="typing-dot" />
        </>
    );

    const configFor = (key: FunctionType): AnnotationConfig => skillConfigs[key] ?? defaultSkillConfig(key);
    const patchConfig = (key: FunctionType, patch: Record<string, any>) =>
        setSkillConfigs((prev) => ({ ...prev, [key]: { ...(prev[key] ?? defaultSkillConfig(key)), ...patch } as AnnotationConfig }));

    // Synthesize picks its sources on the chat surface: while it's the single armed
    // skill, each assistant message gets a select toggle that adds/removes it from
    // the synthesize config's sourceItems (the config modal shows those chips).
    const synthSourceItems = (): SynthSource[] => (configFor('synthesize') as any).sourceItems || [];
    const isSynthSelected = (id: string) => synthSourceItems().some(s => s.id === id);
    const toggleSynthSource = (msg: ChatMessage) => {
        const items = synthSourceItems();
        const next = items.some(s => s.id === msg.id)
            ? items.filter(s => s.id !== msg.id)
            : [...items, { id: msg.id, text: (msg.plainText || msg.content || '').trim(), functionType: msg.skill, label: msg.skill ? skillByKey[msg.skill].label : 'Reply' }];
        patchConfig('synthesize', { sourceItems: next });
    };
    const synthesizeSelecting = armedSkill === 'synthesize';

    const armSkill = async (key: FunctionType) => {
        const willArm = !armedSkills.includes(key);
        const next = willArm ? [key] : [];
        armedSkillsRef.current = next;
        setArmedSkills(next);
        // Arming isn't logged on its own: the chosen scaffold and its configuration
        // ride on the user_input event at send time (see sendChatMessage /
        // runStructuredSkill), so a mind-changed arm-then-switch leaves no orphan event.
        if (!willArm) {
            // Disarming — close its config card if open.
            if (popoverSkill === key) setPopoverSkill(null);
            return;
        }
        if (key === 'frame' || key === 'decompose') {
            // Option-card scaffolds: the framings/domains must be generated FROM
            // the user's focus, so don't pre-generate on arm. Reset any stale
            // focus/options so the guided flow starts at step 1, then open the
            // config modal — the guide (highlight → generate) lives inside it.
            patchConfig(key, { focus: '', selectedIndex: -1, selectedFraming: '', framingSource: 'none', selectedConcepts: [] });
            setSkillOptions(prev => { const n = { ...prev }; delete n[key]; return n; });
            setSkillTheories(prev => { const n = { ...prev }; delete n[key]; return n; });
            setPopoverSkill(key);
        } else {
            // Other single scaffolds have no pre-generation — open the config now.
            setPopoverSkill(key);
        }
    };

    // Closing the config card also disarms its chip: the card is the only way to
    // configure a single scaffold, so dismissing it means abandoning the scaffold.
    // In slash mode the breadcrumb owns the armed scaffold, so closing the panel is
    // non-destructive — it just hides the panel and leaves the scaffold armed.
    const closeConfig = () => {
        const key = popoverSkill;
        setPopoverSkill(null);
        if (!key || slashMode) return;
        armedSkillsRef.current = [];
        setArmedSkills([]);
    };

    // ----- Slash composer handlers (share the same engine/state) -------------
    // The seed op that pre-generates tagged directions for the two dialogue
    // scaffolds (mirrors SeedConfig's backendOp mapping).
    const SEED_OP: Partial<Record<FunctionType, string>> = {
        associate: 'associate-seed',
        thinkOutsideBox: 'think-outside-the-box-seed',
    };

    // Pre-generate the tagged seed directions so the slash menu can show them as a
    // pickable cascade (and the panel hydrates from the same skillOptions).
    const ensureSeeds = async (key: FunctionType) => {
        const op = SEED_OP[key];
        if (!op || skillOptions[key]) return;
        const { title, description } = targetContent({ recentDefault: true });
        const tab = activeTabId;
        const target = targetMessageId;
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ operation: op, selectedText: '', nodeContent: { title, description }, userInput: { nodeId: activeTabId, existingSeeds: [] } }),
            });
            const data = await res.json();
            if (isStaleTab(tab) || isStaleTarget(target)) return;
            setSkillOptions(prev => ({ ...prev, [key]: data.payload?.output ?? [] }));
        } catch (e) { console.error('Seed pre-gen failed:', e); }
    };

    // Arm a scaffold from the slash menu. Slash mode is PANEL-FREE: every target
    // step (highlight, on-surface select, paper search, concept selection) happens
    // in the composer, so we never open the configure panel here.
    const selectSlashSkill = (key: FunctionType) => {
        armedSkillsRef.current = [key];
        setArmedSkills([key]);
        setPopoverSkill(null);
        if (key === 'decompose') {
            // Reset so the guided highlight → generate flow starts clean.
            patchConfig(key, { focus: '', selectedConcepts: [], activeConcept: '', extractedConcepts: [] });
            setSkillOptions(prev => { const n = { ...prev }; delete n[key]; return n; });
            setSkillTheories(prev => { const n = { ...prev }; delete n[key]; return n; });
        }
        // frame: persists its framings across re-arm (like associate/TOB) — don't
        // clear skillOptions here, so re-arming with the same target reuses the
        // previous suggestions instead of regenerating. A highlight re-ground or the
        // Regenerate button refreshes them.
        // associate/thinkOutsideBox: the composer auto-generates the seed directions
        // (with a loading indicator) via onGenerateOptions once armed.
        // synthesize: sources are picked on the chat surface, direction typed inline.
    };

    // Unified generate for the slash composer: frame/decompose extract options from
    // the highlighted focus; associate/TOB pre-generate tagged seed directions. The
    // composer wraps this in a loading indicator.
    const slashGenerate = async (key: FunctionType) => {
        // Frame regenerates on every trigger (arm, and each highlight re-ground), so
        // force past ensureOptions' "already generated" guard; decompose keeps the
        // guard (its extract step runs once per highlighted passage).
        if (key === 'frame') await ensureOptions(key, { force: true });
        else if (key === 'decompose') await ensureOptions(key);
        else if (key === 'associate' || key === 'thinkOutsideBox') await ensureSeeds(key);
    };

    // Regenerate (slash): swap the AI-suggested directions for a fresh set. Unlike
    // the editor panels' "+ More" (which appends), this REPLACES the current
    // suggestions, passing them as exclusions so the new batch is genuinely
    // different. The picked/written direction lives in the config field (frame's
    // refinement, seed's seed), so it survives the swap.
    const slashRegenerate = async (key: FunctionType) => {
        const { title, description } = targetContent({ recentDefault: true });
        const tab = activeTabId;
        const target = targetMessageId;
        if (key === 'frame') {
            const focus = (configFor('frame') as any).focus?.trim?.() || description;
            const existing = skillOptions['frame'] || [];
            try {
                const res = await apiFetch('/api/agent', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ operation: 'frame', selectedText: focus, nodeContent: { title, description }, userInput: { subOperation: 'more', existingFramings: existing, refinement: '' } }),
                });
                const data = await res.json();
                const output = data.payload?.output;
                if (isStaleTab(tab) || isStaleTarget(target)) return;
                if (Array.isArray(output) && output.length) setSkillOptions(prev => ({ ...prev, frame: output }));
            } catch (err) { console.error('Frame regenerate failed:', err); }
            return;
        }
        const op = SEED_OP[key];
        if (!op) return;
        const existing = normalizeSeedSuggestions(skillOptions[key]).map(s => s.text);
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ operation: op, selectedText: '', nodeContent: { title, description }, userInput: { nodeId: activeTabId, existingSeeds: existing } }),
            });
            const data = await res.json();
            if (isStaleTab(tab) || isStaleTarget(target)) return;
            setSkillOptions(prev => ({ ...prev, [key]: data.payload?.output ?? [] }));
        } catch (err) { console.error('Seed regenerate failed:', err); }
    };

    // Decompose (slash): grow the sub-concept sets for the active concept — more
    // concepts under one domain, more domains, or more theory frameworks. Mirrors
    // DecomposeConfig's handleMoreConcepts / more_domains / handleMoreFrameworks.
    const slashDecomposeMore = async (kind: 'concepts' | 'domains' | 'frameworks', domain?: string) => {
        const dcfg = configFor('decompose') as any;
        const concept = dcfg.activeConcept || '';
        const focusText = dcfg.focus?.trim?.() || '';
        const { title, description } = targetContent({ recentDefault: true });
        const tab = activeTabId;
        const call = (subOperation: string, extra: Record<string, any>) => apiFetch('/api/agent', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'decompose', selectedText: focusText,
                nodeContent: { title, description },
                userInput: { nodeId: activeTabId, subOperation, concept, ...extra },
            }),
        }).then(r => r.json()).then(d => d.payload?.output || {});
        try {
            if (kind === 'concepts' && domain) {
                const out = await call('more_concepts', { domain, existingConcepts: (skillOptions.decompose?.[domain]) || [] });
                if (isStaleTab(tab)) return;
                setSkillOptions(prev => {
                    const cur = { ...(prev.decompose || {}) };
                    for (const [d, cs] of Object.entries(out)) cur[d] = Array.from(new Set([...(cur[d] || []), ...(cs as string[])]));
                    return { ...prev, decompose: cur };
                });
            } else if (kind === 'domains') {
                const out = await call('more_domains', { existingDomains: Object.keys(skillOptions.decompose || {}) });
                if (isStaleTab(tab)) return;
                setSkillOptions(prev => {
                    const cur = { ...(prev.decompose || {}) };
                    for (const [d, cs] of Object.entries(out)) if (!cur[d]) cur[d] = cs as string[];
                    return { ...prev, decompose: cur };
                });
            } else if (kind === 'frameworks') {
                const out = await call('more_frameworks', { existingFrameworks: Object.keys(skillTheories.decompose || {}) });
                if (isStaleTab(tab)) return;
                setSkillTheories(prev => {
                    const cur = { ...(prev.decompose || {}) };
                    for (const [f, cs] of Object.entries(out)) cur[f] = Array.from(new Set([...(cur[f] || []), ...(cs as string[])]));
                    return { ...prev, decompose: cur };
                });
            }
        } catch (e) { console.error('Decompose more failed:', e); }
    };

    // Soft-clear the breadcrumb: disarm, nothing destructive.
    const clearSlashSkill = () => {
        armedSkillsRef.current = [];
        setArmedSkills([]);
        setPopoverSkill(null);
    };

    // Header switch. Turning the skills off drops anything armed or targeted, since the
    // plain chat has no UI to see or clear it and it would otherwise steer the next
    // send. The typed draft and the transcript stay.
    const toggleScaffolds = () => {
        if (busy) return;
        if (scaffoldsEnabled) {
            clearSlashSkill();
            setPickerOpen(false);
            setTargetMessageId(null);
        }
        setScaffoldsEnabled(!scaffoldsEnabled);
    };

    // Decompose (slash, panel-free): picking an extracted concept fetches its
    // sub-concepts (research domains + theoretical frameworks) so the composer can
    // show them as a flat multi-select cascade. Mirrors DecomposeConfig.selectConcept.
    const slashPickConcept = async (concept: string) => {
        patchConfig('decompose', { activeConcept: concept, selectedConcepts: [] });
        const focusText = (configFor('decompose') as any).focus?.trim?.() || '';
        const { title, description } = targetContent({ recentDefault: true });
        const tab = activeTabId;
        const call = (subOperation: string) => apiFetch('/api/agent', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                operation: 'decompose', selectedText: focusText,
                nodeContent: { title, description },
                userInput: { nodeId: activeTabId, subOperation, concept },
            }),
        }).then(r => r.json()).then(d => d.payload?.output || {});
        try {
            const [dom, fw] = await Promise.all([call('concept_domains'), call('theoretical_taxonomy')]);
            if (isStaleTab(tab)) return;
            setSkillOptions(prev => ({ ...prev, decompose: dom }));
            setSkillTheories(prev => ({ ...prev, decompose: fw }));
        } catch (e) { console.error('Concept breakdown failed:', e); }
    };

    const chatEndRef = useRef<HTMLDivElement>(null);
    const chatHistoryRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const streamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isStreamActiveRef = useRef(false);

    // Citations are resolved against the *entire session's* references, not just
    // the message that introduced them. A follow-up like "shorten the above into
    // one paragraph" re-cites papers without re-running search, so its own
    // refsStructured is empty — but the paperIds still resolve from earlier
    // messages. Merging keeps inline citations clickable in chat and intact on
    // Apply to Editor. Derived from chatHistory so it survives reloads.
    // Keyed on the messages' reference ids rather than chatHistory itself, so
    // the array keeps its identity while a reply streams (refs only arrive on
    // `done`) and memoized messages aren't all re-rendered on every tick.
    const refsKey = chatHistory
        .map((m) => (m.refsStructured || []).map((r) => r?.paperId).join(','))
        .join('|');
    const sessionRefs = useMemo<RefEntry[]>(() => {
        let acc: RefEntry[] = [];
        for (const m of chatHistory) {
            if (m.refsStructured && m.refsStructured.length) {
                acc = mergeReferences(acc, m.refsStructured);
            }
        }
        return acc;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [refsKey]);

    // The transcript itself is swapped during render (see historyTabId).
    useEffect(() => {
        // Switching conversations: jump straight to the most recent message once the
        // new history has painted (rAF), bypassing the near-bottom auto-scroll gate.
        const raf = requestAnimationFrame(() =>
            chatEndRef.current?.scrollIntoView({ behavior: 'auto' })
        );
        return () => cancelAnimationFrame(raf);
    }, [activeTabId]);

    // ---- Follow new content as it is written -----------------------------------
    // While a reply is being generated or revealed (paragraph by paragraph), keep the view
    // glued to the bottom so the reader doesn't chase it. Following stops the moment the
    // user scrolls up (wheel, touch, or dragging the scrollbar) and resumes once they come
    // back to the bottom. Sending a message always re-engages it.
    const followRef = useRef(true);
    const followBusyRef = useRef(false);
    followBusyRef.current = isLoading || guideBusy;
    const followLoopRef = useRef<number | null>(null);
    // One steady rAF loop that eases the view toward the bottom and ONLY ever moves down.
    // (Repeated browser smooth-scroll calls restart toward a moving target and make the
    // view bounce as blocks appear and the waiting dots disappear.) It runs only while a
    // reply is being generated or revealed, and the user is following.
    const startFollowLoop = () => {
        if (followLoopRef.current !== null) return;
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const tick = () => {
            const el = chatHistoryRef.current;
            const active = followRef.current && (followBusyRef.current || liveRevealIds.size > 0);
            if (!el || !active) { followLoopRef.current = null; return; }
            const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
            if (gap > 0.5) el.scrollTop += reduced ? gap : Math.max(1, gap * 0.2);
            followLoopRef.current = requestAnimationFrame(tick);
        };
        followLoopRef.current = requestAnimationFrame(tick);
    };
    useEffect(() => {
        const el = chatHistoryRef.current;
        const inner = el?.querySelector('.chat-history-inner');
        if (!el || !inner) return;
        const nearBottom = () => el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        // Only EXPLICIT user actions stop the follow; inferring it from scroll positions
        // misfires while our own smooth scroll is still catching up with new content.
        const stop = () => { followRef.current = false; };
        const onScroll = () => { if (nearBottom()) followRef.current = true; };
        const onWheel = (e: WheelEvent) => { if (e.deltaY < 0) stop(); };
        const onKey = (e: KeyboardEvent) => { if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) stop(); };
        // Grabbing the scrollbar itself (a press to the right of the content area).
        const onMouseDown = (e: MouseEvent) => { if (e.target === el && e.offsetX > el.clientWidth) stop(); };
        const ro = new ResizeObserver(() => {
            if (followRef.current && (followBusyRef.current || liveRevealIds.size > 0)) startFollowLoop();
        });
        ro.observe(inner);
        el.addEventListener('scroll', onScroll, { passive: true });
        el.addEventListener('wheel', onWheel, { passive: true });
        el.addEventListener('touchmove', stop, { passive: true });
        el.addEventListener('mousedown', onMouseDown);
        window.addEventListener('keydown', onKey);
        return () => {
            ro.disconnect();
            el.removeEventListener('scroll', onScroll);
            el.removeEventListener('wheel', onWheel);
            el.removeEventListener('touchmove', stop);
            el.removeEventListener('mousedown', onMouseDown);
            window.removeEventListener('keydown', onKey);
            if (followLoopRef.current !== null) { cancelAnimationFrame(followLoopRef.current); followLoopRef.current = null; }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showTutorial, activeTabId]);
    // A new generation started (the user just sent something): follow it from the start.
    useEffect(() => {
        if (!isLoading) return;
        followRef.current = true;
        startFollowLoop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isLoading]);
    // The tour guide started writing a reply: follow it too (unless the user scrolled away).
    useEffect(() => {
        if (guideBusy && followRef.current) startFollowLoop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [guideBusy]);
    // A typed message to the tour guide: bring the user's message and the reply into view.
    const lastMsg0 = chatHistory[chatHistory.length - 1];
    useEffect(() => {
        if (lastMsg0?.role !== 'user') return;
        followRef.current = true;
        startFollowLoop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lastMsg0?.id]);

    useEffect(() => {
        // Only persist once chatHistory belongs to the current tab, so a tab switch
        // doesn't overwrite the new tab's stored history with the previous one.
        if (!activeTabId || historyTabId !== activeTabId) return;
        const write = () => {
            try {
                localStorage.setItem(historyKey(activeTabId), JSON.stringify(chatHistory));
            } catch (err) {
                // A full localStorage must not take down the chat: the transcript stays
                // in memory for this session, and the research record lives in the
                // IndexedDB event log, not here.
                console.error('Could not persist chat history for this tab:', err);
            }
        };
        // While a reply streams, chatHistory changes every ~30 ms; serializing the
        // whole transcript on each tick grows with conversation length. Debounce
        // instead: the write lands once updates pause (e.g. the user's message
        // before the first token), and immediately once the reply finishes.
        if (!isLoading && !guideBusy) { write(); return; }
        const t = setTimeout(write, 1000);
        return () => clearTimeout(t);
        // NOTE: auto-scroll-to-follow while a reply streams in has been removed by
        // request. The view no longer moves on every streaming update; the reader
        // stays wherever they scrolled. (Conversation switches still jump to the
        // latest message via the rAF in the activeTabId effect above.)
    }, [chatHistory, activeTabId, historyTabId, isLoading, guideBusy]);

    // Keep this transcript in step with other browser tabs of the app (e.g. the same
    // conversation open in two windows). Each tab holds the
    // transcript in memory, so without this a stale tab's next save overwrote the
    // other tab's newer turns. The `storage` event fires only in OTHER tabs and only
    // when the value changed, so re-saving the same transcript cannot loop. A tab
    // that is streaming a reply ignores outside updates until it finishes.
    const isLoadingRef = useRef(isLoading);
    useEffect(() => { isLoadingRef.current = isLoading; }, [isLoading]);
    useEffect(() => {
        if (!activeTabId) return;
        const key = historyKey(activeTabId);
        const onStorage = (e: StorageEvent) => {
            if (e.key !== key || isLoadingRef.current) return;
            setChatHistory(loadHistory(activeTabId));
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
    }, [activeTabId]);

    // Auto-name a "New chat" once TITLE_AFTER_EXCHANGES replies have finished, so the
    // title reflects where the conversation went rather than just its first line.
    // Asks the backend for a short topic title from those exchanges; falls back to the
    // first line of the user's first message. Re-checks the title before writing so a
    // rename made while the request was in flight wins.
    const titledTabsRef = useRef<Set<string>>(new Set());
    useEffect(() => {
        if (!activeTabId || historyTabId !== activeTabId || isLoading) return;
        if (activeTab?.title !== NEW_CHAT_TITLE || titledTabsRef.current.has(activeTabId)) return;
        const text = (m: ChatMessage) => (m.plainText || m.content || '').trim();
        const replies = chatHistory.filter((m) => !m.intro && m.role === 'assistant' && text(m));
        if (replies.length < TITLE_AFTER_EXCHANGES) return;
        titledTabsRef.current.add(activeTabId);
        const tabId = activeTabId;
        const lastIncluded = chatHistory.indexOf(replies[TITLE_AFTER_EXCHANGES - 1]);
        const messages = chatHistory.slice(0, lastIncluded + 1)
            .filter((m) => !m.intro && text(m))
            .map((m) => ({ role: m.role, content: text(m) }));
        const firstLine = (messages.find((m) => m.role === 'user')?.content || '').split('\n')[0];
        const fallback = firstLine.length > 50 ? `${firstLine.slice(0, 50).trimEnd()}…` : firstLine;
        apiFetch('/api/agent/title', { method: 'POST', body: JSON.stringify({ messages }) })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null)
            .then((data) => {
                const title = (data?.title || '').trim() || fallback;
                const tab = useEditorStore.getState().tabs.find((t) => t.id === tabId);
                if (tab && tab.title === NEW_CHAT_TITLE && title) updateTabContent(tabId, tab.content, title);
            });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chatHistory, activeTabId, historyTabId, isLoading, activeTab?.title]);

    const handleClearChat = async () => {
        if (window.confirm('Clear this chat? This will erase the message history and the knowledge graph for this idea.')) {
            setChatHistory([]);
            localStorage.removeItem(historyKey(activeTabId));
            if (tourActive) endTour();
            // A scaffold armed against a message that no longer exists would
            // otherwise run on a dangling target.
            setArmedSkills([]);
            setPopoverSkill(null);
            setSkillConfigs({});
            setSkillOptions({});
            setTargetMessageId(null);
            await purgeSession(activeTabId);
        }
    };

    const handleCopy = async (id: string, text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            setCopiedId(id);
            setTimeout(() => setCopiedId(null), 2000);
        } catch (err) {
            console.error('Failed to copy text: ', err);
        }
    };

    // Append an assistant message to the shared editor document for this tab.
    // The editor lives on a separate route (it isn't mounted here), so we write
    // straight to the store — DocumentEditor seeds its content from the tab on
    // mount, so the appended block appears when the user switches to the editor.
    const handleAddToEditor = (msg: ChatMessage) => {
        if (!activeTabId) return;
        // Scaffold results already carry rendered HTML; plain replies are markdown.
        // Either way, link citations to sessionRefs so they resolve in the editor.
        const html = msg.html
            ? citeLinksFromHtml(msg.html, sessionRefs)
            : markdownToHtml(transformCitations(msg.content || '', sessionRefs));
        if (!html.trim()) return;

        const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId);
        updateTabContent(activeTabId, (tab?.content || '') + html);

        // Carry over the message's references so the editor's References panel and
        // any [n] citations in the appended block resolve. Update BOTH the tab
        // references (persisted) AND activeReferences (what the floating panel
        // reads) — mirroring the pipeline path; relying on the DocumentEditor
        // sync effect alone left the panel empty after a chat "Add to editor".
        if (msg.refsStructured && msg.refsStructured.length) {
            const merged = mergeReferences(tab?.references, msg.refsStructured);
            updateTabReferences(activeTabId, merged);
            useUiStore.getState().setActiveReferences(merged);
        }

        setAddedId(msg.id);
        setTimeout(() => setAddedId(null), 2000);
    };

    const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        setChatInput(e.target.value);
    };

    // Auto-grow the composer textarea to fit its content: it stays at the base
    // one-line height and grows only as text wraps to new lines (capped at 150px,
    // then scrolls). Runs after React commits styles so the fixed base height
    // never fights the measured height, and resets when the input is cleared.
    useLayoutEffect(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        const border = el.offsetHeight - el.clientHeight;
        el.style.height = `${Math.min(el.scrollHeight + border, 150)}px`;
    }, [chatInput]);

    // The idea/context a scaffold operates on: the picked target message if any,
    // otherwise the running conversation is grounded by the backend session.
    // Resolve the { title, description } a chat action grounds on. With an explicit
    // target message, that message is the idea. Without one, `recentDefault` decides
    // the fallback: scaffolds ground on the recent conversation (the last few turns),
    // while plain baseline_chat keeps grounding on the editor document.
    const targetContent = ({ recentDefault = false, ignoreTarget = false }: { recentDefault?: boolean; ignoreTarget?: boolean } = {}) => {
        // Scaffold result bubbles keep their text in plainText and leave content empty
        // (sequence steps put only the rationale there), so prefer plainText.
        const messageText = (m: ChatMessage) => (m.plainText?.trim() || m.content || '').trim();
        const title = activeTab?.title || '';

        // Explicit target → ground on that single message. `ignoreTarget` skips
        // this so scaffold runs can use the conversation as BACKGROUND while the
        // targeted message rides separately as the focus (mirrors dialogue:
        // document = background, user's message = subject).
        const target = !ignoreTarget && targetMessageId ? chatHistory.find(m => m.id === targetMessageId) : null;
        if (target) {
            return { title, description: messageText(target) || activeTab?.content || '' };
        }

        if (recentDefault) {
            // No target → ground on the recent conversation: the last few turns
            // (both sides), instead of the static editor document.
            const recent = chatHistory
                .filter(m => !m.intro)
                .map(m => ({ role: m.role, text: messageText(m) }))
                .filter(m => m.text)
                .slice(-RECENT_CONTEXT_MESSAGES)
                .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`)
                .join('\n\n');
            if (recent) return { title, description: recent };
        }
        return { title, description: activeTab?.content || '' };
    };

    // Scaffold results are rendered as cards rather than streamed, so the /api/agent
    // call never writes them to the backend session history. Mirror them in — tagged
    // with the scaffold that produced them — so a later plain-chat turn builds on the
    // result instead of talking past it.
    const recordScaffoldTurn = (key: FunctionType, userText: string, resultText: string) =>
        recordSessionTurns(activeTabId, [
            { role: 'user', content: userText },
            { role: 'assistant', content: `[${skillByKey[key].label} scaffold result]\n\n${resultText}` },
        ]);

    // The backend keeps the conversation the model sees in memory only, so a server
    // restart empties it while this transcript (localStorage) survives. Send the
    // recent turns with each plain-chat message; the backend rebuilds its memory from
    // them when it has none for this conversation. Same format as recordScaffoldTurn.
    const priorTurnsForBackend = () =>
        chatHistory
            .filter((m) => !m.intro)
            .map((m) => {
                const text = (m.plainText?.trim() || m.content || '').trim();
                if (!text) return null;
                const content = m.role === 'assistant' && m.skill && m.html
                    ? `[${skillByKey[m.skill].label} scaffold result]\n\n${text}`
                    : text;
                return { role: m.role, content };
            })
            .filter((t): t is { role: ChatMessage['role']; content: string } => t !== null)
            .slice(-PRIOR_TURNS_FOR_BACKEND);

    // Entry point for the send button / Enter key. Prose skills (and plain chat)
    // stream; option-card / config-card skills run a structured backend call and
    // render a result card. See src/skills.ts for the per-skill interaction.
    const handleSend = () => {
        if (busy) return;
        const skill = armedSkill ? skillByKey[armedSkill] : null;
        if (skill) {
            runStructuredSkill(armedSkill!);
        } else if (tourActive && (!isBaseline || !chatHistory.some(m => m.role === 'user'))) {
            // Scaffold tour: every typed message goes to the guide. Plain tour: only the FIRST
            // one (the user's idea) does; after that the real assistant answers.
            sendTourMessage();
        } else {
            sendChatMessage();
        }
    };

    const sendChatMessage = async (override?: string, guidedOverride?: 'tour_prompt') => {
        // Bind writes to the tab this reply belongs to, so switching chats mid-reply
        // neither loses it nor drops it into the other chat.
        const setHist = historyWriter(activeTabId);
        replyTabRef.current = activeTabId;
        const typed = (override ?? chatInput).trim();
        const skill = armedSkill ? skillByKey[armedSkill] : null;
        // Fold the armed prose skill's optional seed into the message as a steer.
        const cfg = armedSkill ? (configFor(armedSkill) as any) : null;
        const seed = cfg?.seed?.trim?.() || cfg?.motivation?.trim?.() || '';
        if (!typed && !seed || isLoading) return;

        const operation = 'baseline_chat';
        const steer = seed ? `Focus / starting point: ${seed}` : '';
        const displayText = typed || (skill ? `${skill.label}${seed ? `: ${seed}` : ''}` : '');
        const userText = typed && steer ? `${typed}\n\n---\n${steer}` : (typed || steer);

        const userMessage: ChatMessage = { id: Date.now().toString(), role: 'user', content: displayText };
        setHist((prev) => [...prev, userMessage]);
        // Tag sends that came from a tour-guide suggestion, so guided prompts are never
        // mistaken for spontaneous scaffold use in the study logs.
        const guided = guidedOverride
            ?? (tourActive && guidedPromptRef.current
                ? (typed === guidedPromptRef.current ? 'tour_prompt' as const : 'tour_prompt_edited' as const)
                : undefined);
        guidedPromptRef.current = null;
        logUserInput(activeTabId, activeTab?.title || '', {
            query: displayText,
            scaffold: armedSkill ?? undefined,
            scaffoldAction: armedSkill ? configFor(armedSkill) : undefined,
            guided,
        });
        setChatInput('');
        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
        }
        // Applying an armed prose scaffold — close its config panel and disarm the
        // chip so the next scaffold starts clean (plain chat leaves nothing armed).
        if (armedSkill) { setPopoverSkill(null); setArmedSkills([]); }
        setIsLoading(true);

        const aiId = (Date.now() + 1).toString();
        // Add empty AI message placeholder to stream into
        liveRevealIds.add(aiId); // this reply fades in paragraph by paragraph
        setHist((prev) => [...prev, { id: aiId, role: 'assistant', content: '', skill: armedSkill ?? undefined }]);

        let currentAssistantContent = '';

        // Reveal the streamed reply paragraph by paragraph. Text keeps arriving in the
        // background, but only COMPLETED paragraphs are shown, one at a time with a pause
        // scaled to their length (a short heading is quick, a long paragraph lingers), and
        // each new block fades in via CSS. While the next paragraph is still being written
        // the waiting dots show, as before.
        isStreamActiveRef.current = true;
        setIsBackendWaiting(false);
        setStatusText('');
        let displayedLen = 0;
        let nextAt = 0;
        let streamDone = false;
        let finalRefs: RefEntry[] = [];
        let resolveDrain: () => void = () => {};
        const drained = new Promise<void>(r => { resolveDrain = r; });
        if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
        streamIntervalRef.current = setInterval(() => {
            const text = currentAssistantContent;
            const ends = paragraphEnds(text);
            // Once the stream is over the trailing partial paragraph is the last block; while
            // it is still open, a very long unbroken run is released at a sentence end.
            if (streamDone) {
                if (text.length > (ends[ends.length - 1] ?? 0)) ends.push(text.length);
            } else {
                const run = longRunEnd(text, ends[ends.length - 1] ?? 0);
                if (run > 0) ends.push(run);
            }
            const next = ends.find(e => e > displayedLen);
            if (next === undefined) {
                if (streamDone) { clearInterval(streamIntervalRef.current!); setIsBackendWaiting(false); resolveDrain(); }
                else if (isStreamActiveRef.current) setIsBackendWaiting(true);
                return;
            }
            const now = performance.now();
            if (now < nextAt) return;
            setIsBackendWaiting(false);
            const shown = text.slice(0, next);
            // Compress the pauses if a big backlog built up (e.g. the stream ended early).
            let backlog = 0; let prev = next;
            for (const e of ends.filter(x => x > next)) { backlog += paragraphDelay(e - prev); prev = e; }
            const k = backlog > 4000 ? 4000 / backlog : 1;
            nextAt = now + paragraphDelay(next - displayedLen) * k;
            displayedLen = next;
            setHist((prevH) =>
                prevH.map((msg) => (msg.id === aiId ? { ...msg, content: shown } : msg))
            );
        }, 40);

        try {
            const res = await apiFetch(`/api/agent/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation,
                    message: userText,
                    sessionId: activeTabId,
                    nodeContent: targetContent(),
                    priorTurns: priorTurnsForBackend(),
                    // Plain-chat first-run tour: ask the backend for a light, short answer.
                    ...(isBaseline && tourActive ? { tour: true } : {}),
                })
            });
            if (!res.body) throw new Error("No readable stream");
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let sseBuffer = '';

            const processEvent = (event: string) => {
                let dataStr = '';
                for (const line of event.split('\n')) {
                    if (line.startsWith('data: ')) dataStr += line.slice(6);
                    else if (line.startsWith('data:')) dataStr += line.slice(5);
                }
                if (!dataStr) return;
                let parsed: any;
                try { parsed = JSON.parse(dataStr); } catch { return; }

                if (parsed.status) {
                    // A backend processing step (e.g. "Searching literature…"). Show
                    // it in the loading indicator; surface the inter-block bubble so a
                    // step arriving mid-stream is visible.
                    setStatusText(parsed.status);
                    setIsBackendWaiting(true);
                }
                if (parsed.token) {
                    // Don't touch the waiting dots here: the paragraph reveal owns them. Hiding
                    // them on every token made the dots row blink (the page height bounced
                    // by ~60px and the view jumped up and down while following).
                    setStatusText('');
                    currentAssistantContent += parsed.token;
                }
                if (parsed.done) {
                    isStreamActiveRef.current = false;
                    streamDone = true;
                    // (The waiting dots stay until the reveal shows the next paragraph or
                    // finishes, so the page doesn't shrink and bounce just before it grows.)
                    setStatusText('');

                    // Capture structured refs from the done event. Stored on the
                    // message right away (so citations resolve while the last paragraphs
                    // are still being revealed) and merged into sessionRefs (see useMemo
                    // above) so later messages can resolve the same citations.
                    finalRefs = parsed.refsStructured || [];
                    setHist((prev) =>
                        prev.map((msg) => (msg.id === aiId ? { ...msg, refsStructured: finalRefs } : msg))
                    );
                    // Study log: the completed assistant response. Streamed replies
                    // carry no rendered html, so they log as a plain LLM response
                    // (a prose scaffold, if armed, still streams plain text).
                    logOutputRender(activeTabId, activeTab?.title || '', {
                        response: currentAssistantContent,
                        resultType: 'plain',
                        scaffold: armedSkill ?? undefined,
                    });
                }
                if (parsed.error) {
                    console.error('SSE Error:', parsed.error);
                }
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    if (sseBuffer.trim()) processEvent(sseBuffer);
                    break;
                }
                sseBuffer += decoder.decode(value, { stream: true });
                let delimIdx: number;
                while ((delimIdx = sseBuffer.indexOf('\n\n')) !== -1) {
                    const event = sseBuffer.slice(0, delimIdx);
                    sseBuffer = sseBuffer.slice(delimIdx + 2);
                    processEvent(event);
                }
            }
            // The stream is over: let the remaining paragraphs finish revealing, then settle
            // on the full text (a stream that closed without a done event still lands).
            streamDone = true;
            await drained;
            setHist((prev) =>
                prev.map((msg) => (msg.id === aiId ? { ...msg, content: currentAssistantContent } : msg))
            );
        } catch (error) {
            console.error('Chat failed:', error);
            isStreamActiveRef.current = false;
            setIsBackendWaiting(false);
            setStatusText('');
            if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
            setHist((prev) =>
                prev.map((msg) =>
                    msg.id === aiId
                        ? { ...msg, content: currentAssistantContent + "\n\n*(Error: Failed to fetch response)*" }
                        : msg
                )
            );
        } finally {
            isStreamActiveRef.current = false;
            setStatusText('');
            setTimeout(() => {
                setIsBackendWaiting(false);
                if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
                streamIntervalRef.current = null;
            }, 600);
            // Plain-chat tour: the guide reacts to what the real assistant just said.
            if (isBaseline && tourActive && currentAssistantContent.trim()) tourReactRef.current = true;
            liveRevealIds.delete(aiId);
            setIsLoading(false);
        }
    };

    // Turn a structured scaffold's payload.output into display-ready section HTML,
    // identical to the editor pipeline (usePipelineRunner.executeStep) and the
    // sequence flow: markdownToHtml + transformCitations, so single-scaffold results
    // render with the same styling and author-year citations as sequence results.
    // Returns the body HTML plus the subset of refs actually cited in it.
    const outputToSectionHtml = (
        skill: FunctionType,
        cfg: any,
        output: any,
        baseRefs: RefEntry[],
        payloadRefs: RefEntry[],
    ): { html: string; markdown: string; citedRefs: RefEntry[] } => {
        const allRefs = mergeReferences(baseRefs, payloadRefs);
        // Every branch builds ONE markdown string. The chat renders it with
        // ReactMarkdown (full GFM, same as plain chat); the HTML derived from it
        // feeds "Add to editor", Copy and logging exactly as before.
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
    };

    // Run an option-card / config-card skill as a single backend call and append
    // the result as an assistant "result card" message.
    const runStructuredSkill = async (key: FunctionType) => {
        // Bind writes to the tab this reply belongs to, so switching chats mid-reply
        // neither loses it nor drops it into the other chat.
        const setHist = historyWriter(activeTabId);
        replyTabRef.current = activeTabId;
        const skill = skillByKey[key];
        const cfg = configFor(key) as any;
        const typed = chatInput.trim();
        // Mirror the dialogue contract: the conversation (or document) is
        // BACKGROUND only — sent as nodeContent.description. The prompt's actual
        // subject (selectedText/focus) is (1) the user-targeted message, or the
        // message text highlighted in the guided flow (cfg.focus); plus (2) the
        // user's configuration-panel input, which rides in each skill's own
        // fields (motivation, seed, freeformPrompt, direction, criteria…).
        // Never fall back to the whole description as focus — that double-feeds
        // the entire context and sends the gap agent searching every topic.
        const { title, description } = targetContent({ recentDefault: true, ignoreTarget: true });
        const targetMsg = targetMessageId ? chatHistory.find(m => m.id === targetMessageId) : null;
        const targetText = targetMsg ? (targetMsg.plainText?.trim() || targetMsg.content || '').trim() : '';
        // Decompose is the only highlight-driven scaffold left, so its on-surface
        // highlight (cfg.focus) wins over a targeted message. Every other scaffold —
        // frame included — grounds like the dialogue scaffolds: the targeted message
        // is the focus, else the recent conversation.
        const focusText = key === 'decompose'
            ? (cfg.focus?.trim?.() || targetText)
            : (targetText || cfg.focus?.trim?.() || '');

        // Build the per-skill /api/agent request. Shapes mirror usePipelineRunner.
        let body: any = null;
        if (key === 'decompose') {
            if (!cfg.selectedConcepts?.length) return;
            body = {
                operation: 'decompose', selectedText: focusText,
                nodeContent: { title, description },
                userInput: { subOperation: 'finalize', selectedConcepts: cfg.selectedConcepts, appendExplanations: cfg.appendExplanations, nodeId: activeTabId, theoreticalFrameworks: skillTheories['decompose'] || {} },
            };
        } else if (key === 'frame') {
            // Associate-style: the chosen/written framing lives in cfg.refinement
            // (a picked card fills it; the user may edit it or write their own).
            // Recover the framing type when the text still matches a suggested card.
            const framingText = (cfg.refinement || '').trim();
            if (!framingText) return;
            const framings = skillOptions['frame'] || [];
            const matched = framings.find((o: any) => (o.framing || '').trim() === framingText);
            body = {
                operation: 'frame-finalize', selectedText: focusText,
                nodeContent: { title, description },
                userInput: { priorStepOutputs: '' },
                context: { nodeId: activeTabId, selectedFraming: framingText, framingType: matched?.type || '', refinement: '' },
            };
        } else if (key === 'elaborate') {
            body = {
                operation: 'elaborate', nodeContent: { title, description },
                userInput: { articleIds: cfg.paperIds || [], motivation: cfg.motivation || '', selectedText: focusText },
                context: { nodeId: activeTabId },
            };
        } else if (key === 'critique') {
            const isFreeform = (cfg.freeformPrompt || '').trim().length > 0;
            body = {
                operation: 'critique', selectedText: focusText,
                nodeContent: { title, description },
                userInput: isFreeform
                    ? { mode: 'freeform', freeformPrompt: cfg.freeformPrompt, selectedText: focusText }
                    : { mode: 'direct', criteria: metricsForSets(cfg.selectedSets || []) },
                context: { nodeId: activeTabId },
            };
        } else if (key === 'associate' || key === 'thinkOutsideBox') {
            // Dialogue scaffolds run one-shot (non-streaming) in chat too: the backend
            // `-node` variant grounds a single, detailed development on the idea, steered
            // by the config seed and any typed direction. Mirrors usePipelineRunner.
            const steer = [cfg.seed?.trim?.(), typed].filter(Boolean).join('\n');
            body = {
                operation: skill.editorBackendOp,
                selectedText: focusText,
                nodeContent: { title, description },
                userInput: { seed: steer, selectedText: focusText },
                context: { nodeId: activeTabId },
            };
        } else if (key === 'synthesize') {
            // Sources are the messages the user selected on the chat surface
            // (cfg.sourceItems), each carrying its own text snapshot.
            const sources = ((cfg.sourceItems || []) as SynthSource[])
                .filter(it => it.text.trim())
                .map(it => ({ functionType: it.functionType || 'baseline_chat', selectedText: '', output: it.text }));
            if (!sources.length) return;
            body = {
                operation: 'synthesize', selectedText: focusText,
                nodeContent: { title, description },
                userInput: { sourceAnnotations: sources, direction: cfg.direction || '' },
                context: { nodeId: activeTabId },
            };
        }
        if (!body) return;
        // Papers already cited in this chat, with their ids. The conversation reaches
        // the model with citation ids stripped, so without this list a scaffold that
        // mentions an earlier paper can only write it as plain, unlinkable text.
        // Decompose's explanations deliberately carry no citations.
        if (key !== 'decompose' && sessionRefs.length) {
            body.userInput = {
                ...(body.userInput || {}),
                knownRefs: sessionRefs.map(r => ({ paperId: r.paperId, authors: (r.authors || []).slice(0, 3), year: r.year, title: r.title })),
            };
        }

        // In slash mode the composer writes the user's typed query into the armed
        // The user message renders in two parts: [scaffold] [selection]. `selection`
        // is what the user picked on the scaffold's options — or the text they typed /
        // edited into them. In slash mode the composer writes that text into the
        // scaffold's config field, NOT chatInput, so we read it back from cfg (with a
        // direct-typed chatInput taking precedence for chips mode). The study-log
        // `query` keeps its prior meaning (the raw composer text is already captured
        // in scaffoldAction/cfg).
        // Decompose ignores typed text in generation (its work is concept selection),
        // so the bubble must always show the selected concepts — never the inert typed
        // text. Every other scaffold lets a direct-typed steer take precedence.
        const selection = key === 'decompose'
            ? scaffoldSelection(key, cfg)
            : (typed || scaffoldSelection(key, cfg, skillOptions['frame'] || []));
        // The scaffold name leads the message text itself (no separate badge chip):
        // "Frame: <selection>", or just the label when there's no selection. Reused
        // as the backend session mirror so a later plain-chat turn sees the scaffold.
        const displayText = selection ? `${skill.label}: ${selection}` : `${skill.label}`;
        const logQuery = typed || `${skill.label}`;
        const userMessage: ChatMessage = { id: Date.now().toString(), role: 'user', content: displayText };
        const aiId = (Date.now() + 1).toString();
        liveRevealIds.add(aiId); // its result fades in paragraph by paragraph
        setHist(prev => [...prev, userMessage, { id: aiId, role: 'assistant', content: '', skill: key }]);
        logUserInput(activeTabId, activeTab?.title || '', {
            query: logQuery,
            scaffold: key,
            scaffoldAction: cfg,
        });
        setChatInput('');
        // Applying the scaffold — close its config panel and disarm the chip so the
        // next scaffold starts clean.
        setPopoverSkill(null);
        setArmedSkills([]);
        setIsLoading(true);
        setIsBackendWaiting(true);
        // Show which skill is running immediately; the run-stream endpoint then
        // refines it with the backend's fine-grained steps ("Searching papers…",
        // "Reading paper full text…", "Writing the response…") as they happen.
        setStatusText(`Using ${skill.label}…`);
        try {
            const data = await runAgentOperation(body, (status) => setStatusText(`${skill.label}: ${status}`));
            if (data.graphDelta) useUiStore.getState().setGraphDelta(data.graphDelta);
            const payloadRefs: RefEntry[] = data.payload?.refsStructured || [];
            // Render to section HTML (same path as the sequence flow) so the result
            // bubble gets the skill badge + .chat-step-body styling and author-year
            // citations. The rationale line is omitted for single scaffolds (no plan).
            const { html, markdown, citedRefs } = outputToSectionHtml(key, cfg, data.payload?.output, sessionRefs, payloadRefs);
            const plain = visibleText(html);
            // Prefer the frontend-derived cited subset, but fall back to the
            // backend's already-cited payloadRefs — the backend filters refs to
            // the papers actually cited in the output, so this recovers refs
            // whenever the html-based re-filter comes up empty (e.g. a cite mark
            // was stripped) instead of silently dropping them from the panel.
            const msgRefs = citedRefs.length ? citedRefs : payloadRefs;
            setHist(prev => prev.map(m => m.id === aiId ? { ...m, content: '', html, markdown, plainText: plain, refsStructured: msgRefs } : m));
            logOutputRender(activeTabId, activeTab?.title || '', {
                response: plain,
                resultType: 'scaffolded',
                scaffold: key,
            });
            // Safety net: if the bubble unmounts mid-reveal, don't leave the guide waiting.
            setTimeout(() => { liveRevealIds.delete(aiId); setRevealTick(t => t + 1); }, 8000);
            await recordScaffoldTurn(key, displayText, plain);
            // Only react to a real, non-empty result (an empty one has nothing to comment on).
            if (tourActive && plain.trim()) tourReactRef.current = true;
        } catch (err) {
            console.error('Structured skill failed:', err);
            liveRevealIds.delete(aiId);
            setHist(prev => prev.map(m => m.id === aiId ? { ...m, content: '*(Error: failed to run scaffold)*' } : m));
        } finally {
            setIsBackendWaiting(false);
            setStatusText('');
            setIsLoading(false);
        }
    };

    // Pre-generate options for option-card skills (frame framings, decompose
    // concepts) so the customize popover shows the same pickable cards the editor
    // does. Fired when such a skill's popover opens.
    const ensureOptions = async (key: FunctionType, { force = false }: { force?: boolean } = {}) => {
        if (key !== 'frame' && key !== 'decompose') return;
        if (!force && skillOptions[key]) return;
        const { title, description } = targetContent({ recentDefault: true });
        // Frame grounds on the target/recent context (description). Decompose still
        // grounds on the passage the user highlighted in its guided flow (cfg.focus),
        // falling back to the whole idea.
        const focus = (configFor(key) as any).focus?.trim?.() || description;
        const tab = activeTabId;
        const target = targetMessageId;
        try {
            if (key === 'decompose') {
                // Stage 1 only: extract the concepts to pick from. Domain and
                // framework breakdowns run on-demand once the user picks a concept
                // (handled inside DecomposeConfig).
                const res = await apiFetch('/api/agent', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ operation: 'decompose', selectedText: focus, nodeContent: { title, description }, userInput: { nodeId: activeTabId, subOperation: 'extract' } }),
                });
                const data = await res.json();
                const concepts: string[] = data.payload?.extractedConcepts || data.payload?.output || [];
                if (isStaleTab(tab)) return;
                patchConfig('decompose', { extractedConcepts: concepts, activeConcept: '', selectedConcepts: [] });
                setSkillOptions(prev => ({ ...prev, decompose: {} }));
                setSkillTheories(prev => ({ ...prev, decompose: {} }));
                return;
            }
            // frame: pre-generate the framing options as before.
            const res = await apiFetch('/api/agent', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ operation: key, selectedText: focus, nodeContent: { title, description }, userInput: { nodeId: activeTabId } }),
            });
            const data = await res.json();
            if (isStaleTab(tab) || isStaleTarget(target)) return;
            setSkillOptions(prev => ({ ...prev, [key]: data.payload?.output ?? [] }));
        } catch (err) { console.error('Option pre-gen failed:', err); }
    };

    // Guided flow for the two option-card scaffolds: while frame/decompose is
    // armed but options haven't been generated yet, the user is asked to highlight
    // a passage in a chat message (its text becomes the focus), then generate.
    const guideSkill: FunctionType | null =
        armedSkill && (armedSkill === 'frame' || armedSkill === 'decompose') && !skillOptions[armedSkill]
            ? armedSkill : null;
    const guideFocus = guideSkill ? ((configFor(guideSkill) as any).focus || '') : '';

    // Capture a text selection made inside the chat transcript as the focus for
    // the active guided scaffold.
    const captureGuideSelection = () => {
        // Only decompose is highlight-driven, and only during its pre-options guide
        // (guideSkill). Frame and every other scaffold ground on the target/recent
        // context instead, so a transcript highlight no longer re-grounds them.
        const target: FunctionType | null = guideSkill === 'decompose' ? 'decompose' : null;
        if (!target) return;
        const sel = window.getSelection()?.toString().trim();
        if (!sel) return;
        const cur = ((configFor(target) as any).focus ?? '').trim();
        if (sel === cur) return;
        patchConfig(target, { focus: sel });
    };

    // Step 2 of the guide: generate framings/domains from the captured focus, then
    // open the config panel to pick from them.
    const generateGuideOptions = async (key: FunctionType) => {
        setGuideLoading(true);
        try {
            await ensureOptions(key);
            if (armedSkillsRef.current.length === 1 && armedSkillsRef.current[0] === key) {
                setPopoverSkill(key);
            }
        } finally {
            setGuideLoading(false);
        }
    };


    // The empty assistant placeholder already renders a typing indicator while we
    // wait for the first token; suppress the standalone waiting bubble in that case
    // so only one indicator shows. The standalone bubble still covers mid-stream gaps.
    const lastMsg = chatHistory[chatHistory.length - 1];
    const showingPlaceholderTyping = (isLoading || guideBusy) && lastMsg?.role === 'assistant' && !lastMsg.content.trim();
    // Cold start (Type A): with no conversation yet, scaffolds have nothing to
    // ground pre-generation on, so the skill chips are disabled until the user
    // has sent at least one message.
    const noConversation = chatHistory.length === 0;

    // ---- First-run tour guide (lives in the REAL chat) -------------------------
    // A model-driven guide posts into the transcript and answers plain messages while
    // the tour is on; "/" runs real scaffolds as usual. Guide messages (and chip taps)
    // are flagged `intro` so they never reach grounding (priorTurns, recent context,
    // titles) or the study logs; the user's first typed reply is their idea, which IS
    // real content. The tour state lives per tab and survives reload via localStorage.
    // In the plain chat the guide is a "prompting coach": typed messages go to the REAL assistant
    // and the guide only suggests prompts (which fill the input box) and reacts to replies.
    // The intro tour is disabled in the baseline (plain) chat: it never starts, a
    // tour in progress is hidden until the skills are switched back on, and "Replay intro" is hidden. The plain-chat tour code is
    // kept so it can be switched back on here.
    const tourEnabled = !isBaseline;
    const seenKey = INTRO_SEEN_KEY;
    const tabKey = TOUR_TAB_KEY;
    const [tourTab, setTourTab] = useState<string | null>(() => {
        try { return localStorage.getItem(tabKey); } catch { return null; }
    });
    // First-run tour still to come. Read regardless of the switch, so turning the skills
    // on for the first time starts it.
    const [tourUnseen, setTourPending] = useState(() => {
        try { return !localStorage.getItem(seenKey) && !localStorage.getItem(tabKey); } catch { return false; }
    });
    const tourPending = tourEnabled && tourUnseen;
    const tourActive = tourEnabled && !!activeTabId && tourTab === activeTabId;
    // Text of the guide's last suggested prompt, to tag the user's send as guided in the logs.
    const guidedPromptRef = useRef<string | null>(null);
    const tourStartedRef = useRef(false);
    const tourReactRef = useRef(false);
    // Bumped whenever a live scaffold result finishes fading in (the guide waits for it).
    const [revealTick, setRevealTick] = useState(0);

    const endTour = () => {
        try { localStorage.setItem(seenKey, '1'); localStorage.removeItem(tabKey); } catch { /* ignore */ }
        setTourTab(null);
    };

    // What the guide sees: the transcript, with each real scaffold run summarized as a note.
    const guideTurns = (hist: ChatMessage[]): IntroTurn[] => hist.flatMap((m): IntroTurn[] => {
        const text = (m.plainText?.trim() || m.content || '').trim();
        if (!text) return [];
        if (m.role === 'assistant' && m.skill && m.html) {
            return [{ role: 'user', content: `<ran>The user ran the real ${skillByKey[m.skill].label} scaffold. Abridged result: ${text.slice(0, 600)}</ran>` }];
        }
        if (isBaseline && m.role === 'assistant' && !m.intro) {
            return [{ role: 'user', content: `<ran>The assistant replied. Abridged reply: ${text.slice(0, 600)}</ran>` }];
        }
        return [{ role: m.role, content: text }];
    });

    const runGuide = async (hist: ChatMessage[]) => {
        // Bind writes to the tab this reply belongs to, so switching chats mid-reply
        // neither loses it nor drops it into the other chat.
        const setHist = historyWriter(activeTabId);
        replyTabRef.current = activeTabId;
        const aiId = `intro-${Date.now()}`;
        setGuideBusy(true);
        setStatusText('');
        setHist(prev => [...prev, { id: aiId, role: 'assistant', content: '', intro: true }]);
        // Same paragraph-by-paragraph reveal as the normal chat. Markers (chips, ideas,
        // query...) are stripped from the target and only revealed once the text is done.
        let raw = '';
        let target = '';
        let shownLen = 0;
        let nextAt = 0;
        let streamDone = false;
        // The visible text is complete once a control marker starts (or the stream ends), so
        // its last paragraph need not wait for the markers that follow it to finish streaming.
        let textDone = false;
        let final = parseIntro('');
        let resolveDrain: () => void = () => {};
        const drained = new Promise<void>(r => { resolveDrain = r; });
        liveRevealIds.add(aiId);
        const iv = setInterval(() => {
            const ends = paragraphEnds(target);
            if (streamDone || textDone) {
                if (target.length > (ends[ends.length - 1] ?? 0)) ends.push(target.length);
            } else {
                const run = longRunEnd(target, ends[ends.length - 1] ?? 0);
                if (run > 0) ends.push(run);
            }
            const next = ends.find(e => e > shownLen);
            if (next === undefined) {
                if (streamDone) {
                    clearInterval(iv);
                    const p = final;
                    setHist(prev => prev.map(m => m.id === aiId
                        ? { ...m, content: p.text, introChips: p.chips, introTry: p.tries, introIdeas: p.ideas, introAsks: p.asks, ...(p.elab ? { introElab: p.elab } : {}), ...(p.decomp ? { introDecomp: p.decomp } : {}) }
                        : m));
                    resolveDrain();
                }
                return;
            }
            const now = performance.now();
            if (now < nextAt) return;
            nextAt = now + paragraphDelay(next - shownLen);
            const shown = target.slice(0, next);
            shownLen = next;
            setHist(prev => prev.map(m => m.id === aiId ? { ...m, content: shown } : m));
        }, 40);
        try {
            await streamIntro(guideTurns(hist), {
                onToken: (tok) => {
                    raw += tok;
                    target = parseIntro(raw).text;
                    if (/<(?:chips|idea|ask|try|query|motivation|end)/.test(raw)) textDone = true;
                },
                onStatus: setStatusText,
            }, undefined, isBaseline ? 'plain' : undefined);
            final = parseIntro(raw);
            target = final.text;
            streamDone = true;
            await drained;
            if (final.end) endTour();
        } catch {
            clearInterval(iv);
            // Drop an empty placeholder; the user can just keep chatting.
            setHist(prev => prev.filter(m => m.id !== aiId || m.content));
        } finally {
            clearInterval(iv);
            liveRevealIds.delete(aiId);
            setGuideBusy(false);
            setStatusText('');
        }
    };

    const startTour = (tabId: string) => {
        try { localStorage.setItem(tabKey, tabId); localStorage.removeItem(seenKey); } catch { /* ignore */ }
        setTourTab(tabId);
        void runGuide([]);
    };

    // First run: begin in the first empty chat once the store has hydrated.
    useEffect(() => {
        if (!tourPending || tourStartedRef.current) return;
        if (!activeTabId || historyTabId !== activeTabId || chatHistory.length > 0 || isLoading || guideBusy) return;
        if (!useEditorStore.persist.hasHydrated()) return;
        tourStartedRef.current = true;
        setTourPending(false);
        startTour(activeTabId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tourPending, activeTabId, historyTabId, chatHistory.length, isLoading, guideBusy]);

    // Example idea loaded: run the tour in that conversation, starting from the idea. Waits
    // for the tab switch so the guide's reply lands in the new transcript, not the old one.
    useEffect(() => {
        const id = exampleTourRef.current;
        if (!id || activeTabId !== id || historyTabId !== id || isLoading || guideBusy) return;
        if (!chatHistory.some(m => m.role === 'user' && !m.intro)) return;
        exampleTourRef.current = null;
        // This replaces any first-run tour that has not started yet.
        tourStartedRef.current = true;
        setTourPending(false);
        try { localStorage.setItem(tabKey, id); localStorage.removeItem(seenKey); } catch { /* ignore */ }
        setTourTab(id);
        void runGuide(chatHistory);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTabId, historyTabId, chatHistory, isLoading, guideBusy]);

    // Baseline chat: send the loaded example idea as the user's first message (the real
    // assistant answers it). Waits for the tab switch so the reply lands in the new chat.
    // Tagged as a tour prompt in the logs: it is a ready-made idea, not one the user wrote.
    useEffect(() => {
        const pending = exampleSendRef.current;
        if (!pending || activeTabId !== pending.id || historyTabId !== pending.id || isLoading || guideBusy) return;
        exampleSendRef.current = null;
        void sendChatMessage(pending.text, 'tour_prompt');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTabId, historyTabId, isLoading, guideBusy]);

    const replayIntro = () => {
        setShowTutorial(false);
        try { localStorage.removeItem(seenKey); localStorage.removeItem(tabKey); } catch { /* ignore */ }
        tourStartedRef.current = false;
        setTourTab(null);
        if (chatHistory.length > 0) createConversation();
        setTourPending(true);
    };

    // A real scaffold run finished: the guide reacts to it and suggests the next move.
    useEffect(() => {
        // Wait until the result has finished fading in, so the guide speaks after it.
        if (!tourReactRef.current || isLoading || guideBusy || liveRevealIds.size > 0) return;
        tourReactRef.current = false;
        if (tourActive) void runGuide(chatHistory);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isLoading, guideBusy, tourActive, chatHistory, revealTick]);

    // Plain message while the tour is on → the guide answers. The first typed message
    // is the user's idea and stays real content; later replies are guide chatter.
    const sendTourMessage = () => {
        const typed = chatInput.trim();
        if (!typed || guideBusy || isLoading) return;
        const isIdea = !chatHistory.some(m => m.role === 'user');
        const userMsg: ChatMessage = { id: Date.now().toString(), role: 'user', content: typed, ...(isIdea ? {} : { intro: true }) };
        const next = [...chatHistory, userMsg];
        setChatHistory(next);
        // The plain chat's first message is real study input even though the guide answers it.
        if (isBaseline && isIdea) logUserInput(activeTabId, activeTab?.title || '', { query: typed });
        setChatInput('');
        if (textareaRef.current) textareaRef.current.style.height = 'auto';
        void runGuide(next);
    };
    const tourChip = (label: string) => {
        if (guideBusy || isLoading) return;
        if (/skip (the )?tour/i.test(label)) { endTour(); return; }
        const next = [...chatHistory, { id: Date.now().toString(), role: 'user' as const, content: label, intro: true }];
        setChatHistory(next);
        void runGuide(next);
    };
    // Elaborate walkthrough: the guide's latest query + motivation (or a fallback derived
    // from the user's idea). The composer opens its paper search with the query filled
    // in; the motivation is pre-filled below when Elaborate is armed during the tour.
    const elabGuide = (() => {
        if (!tourActive) return null;
        const fromGuide = [...chatHistory].reverse().find(m => m.intro && m.introElab)?.introElab;
        if (fromGuide) return fromGuide;
        const idea = chatHistory.find(m => m.role === 'user' && !m.intro)?.content || '';
        const query = idea.replace(/[^\w\s-]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 8).join(' ');
        return query ? { query, motivation: 'I want to expand the most important point of this idea with concrete evidence and references.' } : null;
    })();
    const elabFilledRef = useRef(false);
    useEffect(() => {
        if (armedSkill !== 'elaborate') { elabFilledRef.current = false; return; }
        if (!tourActive || !elabGuide?.motivation || elabFilledRef.current) return;
        elabFilledRef.current = true;
        if (!((configFor('elaborate') as any).motivation || '').trim()) patchConfig('elaborate', { motivation: elabGuide.motivation });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [armedSkill, tourActive, elabGuide?.motivation]);

    // Decompose walkthrough: the broad term the guide suggested. The composer offers a
    // one-tap "Use" button that sets it as the focus (same as highlighting it).
    const decompGuide = tourActive
        ? ([...chatHistory].reverse().find(m => m.intro && m.introDecomp)?.introDecomp || null)
        : null;

    // Example-idea chip: send the fuller description as the user's own idea, so the
    // scaffolds have real context to work on (the first user message is real content).
    const tourIdea = (idea: { title: string; body: string }) => {
        if (guideBusy || isLoading) return;
        // The idea is real study input in the plain chat even though the guide answers it.
        if (isBaseline) logUserInput(activeTabId, activeTab?.title || '', { query: idea.body, guided: 'tour_prompt' });
        const isIdea = !chatHistory.some(m => m.role === 'user');
        const next = [...chatHistory, { id: Date.now().toString(), role: 'user' as const, content: idea.body, ...(isIdea ? {} : { intro: true }) }];
        setChatHistory(next);
        void runGuide(next);
    };
    // Plain chat: a suggested prompt fills the input box (editable) instead of sending.
    const tourAsk = (a: { label: string; prompt: string }) => {
        if (busy) return;
        guidedPromptRef.current = a.prompt;
        setChatInput(a.prompt);
        textareaRef.current?.focus();
    };
    const tourTry = (k: string) => {
        const key = (k === 'think-outside-the-box' ? 'thinkOutsideBox' : k) as FunctionType;
        if (!skillByKey[key] || busy) return;
        selectSlashSkill(key);
        textareaRef.current?.focus();
    };

    // Per-message handlers, kept identity-stable so memoized ChatMessageItems don't
    // re-render on every keystroke. The ref always points at this render's closures.
    const messageActionsRef = useRef<ChatMessageActions | null>(null);
    messageActionsRef.current = {
        copy: handleCopy,
        addToEditor: handleAddToEditor,
        toggleTarget: (id) => setTargetMessageId((cur) => (cur === id ? null : id)),
        toggleSynthSource,
        revealDone: (id) => { liveRevealIds.delete(id); setRevealTick(t => t + 1); },
    };
    const messageActions = useMemo<ChatMessageActions>(() => ({
        copy: (id, text) => messageActionsRef.current!.copy(id, text),
        addToEditor: (msg) => messageActionsRef.current!.addToEditor(msg),
        toggleTarget: (id) => messageActionsRef.current!.toggleTarget(id),
        toggleSynthSource: (msg) => messageActionsRef.current!.toggleSynthSource(msg),
        revealDone: (id) => messageActionsRef.current!.revealDone(id),
    }), []);

    return (
        <div className="chat-shell">
            {/* Conversation sidebar — conversations reuse editor tabs */}
            <aside className="chat-conversations">
                <button className="chat-new-btn" onClick={createConversation}>
                    <Plus size={15} /> New chat
                </button>
                <div className="chat-conversation-list">
                    {conversations.map((c) => (
                        <div
                            key={c.id}
                            className={`chat-conversation-item${c.id === activeTabId ? ' active' : ''}`}
                            onClick={() => setActiveTab(c.id)}
                        >
                            <MessageSquare size={13} className="chat-conversation-icon" />
                            {renamingId === c.id ? (
                                <input
                                    className="chat-conversation-rename"
                                    autoFocus
                                    value={renameValue}
                                    onChange={(e) => setRenameValue(e.target.value)}
                                    onClick={(e) => e.stopPropagation()}
                                    onBlur={() => commitRename(c.id)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') commitRename(c.id);
                                        if (e.key === 'Escape') setRenamingId(null);
                                    }}
                                />
                            ) : (
                                <span
                                    className="chat-conversation-title"
                                    onDoubleClick={(e) => { e.stopPropagation(); setRenamingId(c.id); setRenameValue(c.title || 'New chat'); }}
                                    title="Double-click to rename"
                                >
                                    {c.title || 'New chat'}
                                </span>
                            )}
                            {conversations.length > 1 && (
                                <button
                                    className="chat-conversation-close"
                                    onClick={(e) => { e.stopPropagation(); deleteConversation(c.id); }}
                                    title="Delete conversation"
                                >
                                    <X size={12} />
                                </button>
                            )}
                        </div>
                    ))}
                </div>
            </aside>

            <div className="chat-main">
                {/* Header */}
                <div className="chat-page-header">
                    {showTutorial ? (
                        <button type="button" className="chat-header-back" onClick={() => setShowTutorial(false)}>
                            <ArrowLeft size={14} /> Back to chat
                        </button>
                    ) : (
                        <span className="chat-header-title"><MessageSquare size={14} /> <span className="chat-header-title-text">{activeTab?.title || 'New chat'}</span></span>
                    )}
                    <div className="session-actions">
                        <button
                            type="button"
                            role="switch"
                            aria-checked={scaffoldsEnabled}
                            className="scaffold-switch"
                            onClick={toggleScaffolds}
                            disabled={busy}
                            title={busy
                                ? 'Wait for the reply to finish'
                                : scaffoldsEnabled ? 'Turn off the scaffolding AI skills' : 'Turn on the scaffolding AI skills'}
                        >
                            <span className="scaffold-switch-track"><span className="scaffold-switch-thumb" /></span>
                            Scaffolding skills
                        </button>
                        <HeaderMenu>
                            {SHOW_EDITOR_ENTRANCE && (
                                <HeaderMenuItem icon={<FileText size={14} />} onClick={() => navigate('/editor')} title="Switch to the editor interface">
                                    Editor
                                </HeaderMenuItem>
                            )}
                            {/* Skills on: tutorial for the scaffolding moves, plus a replay of the
                                conversational intro. Skills off: a cheatsheet of the same seven moves. */}
                            <HeaderMenuItem
                                icon={showTutorial ? <X size={14} /> : <HelpCircle size={14} />}
                                onClick={() => setShowTutorial(v => !v)}
                                title={isBaseline ? 'A guide to the seven scaffolding moves' : 'How the scaffolding moves work'}
                            >
                                {showTutorial ? 'Close ' : ''}{isBaseline ? 'Cheatsheet' : 'Tutorial'}
                            </HeaderMenuItem>
                            {tourEnabled && (
                                <HeaderMenuItem icon={<RotateCcw size={14} />} onClick={replayIntro} title="Replay the intro conversation">
                                    Replay intro
                                </HeaderMenuItem>
                            )}
                            <HeaderMenuItem
                                icon={<Download size={14} />}
                                onClick={async () => {
                                    // Snapshot the final idea (the shared editor body) before export.
                                    logFinalContent(activeTabId, activeTab?.title || '', activeTab?.content || '');
                                    const count = await downloadLogs(activeTabId);
                                    if (count === 0) alert('No log data to download for this idea yet.');
                                }}
                                title="Download log data for this idea"
                            >
                                Download logs
                            </HeaderMenuItem>
                            <div className="header-menu-section">Example ideas</div>
                            {EXAMPLE_IDEAS.map((ex) => (
                                <HeaderMenuItem key={ex.title} icon={<Lightbulb size={14} />} onClick={() => { setShowTutorial(false); loadExample(ex); }} title="Load this example in a new chat">
                                    {ex.title}
                                </HeaderMenuItem>
                            ))}
                            <div className="header-menu-divider" />
                            <HeaderMenuItem danger icon={<Trash2 size={14} />} onClick={handleClearChat} title="Clear this chat (messages, knowledge graph)">
                                Clear chat
                            </HeaderMenuItem>
                        </HeaderMenu>
                    </div>
                </div>

                {showTutorial ? <TutorialView variant={isBaseline ? 'cheatsheet' : 'chat'} /> : (<>
                            <div className="chat-history" ref={chatHistoryRef} onMouseUp={captureGuideSelection}>
                              {tourActive && (
                                  <div className="tour-bar">
                                      <span>{isBaseline ? 'Tour guide is on. Chat as usual, or tap a suggestion to fill the box.' : 'Tour guide is on. Reply to it, or type “/” to run any move for real.'}</span>
                                      <button onClick={endTour}>Skip tour</button>
                                  </div>
                              )}
                              <div className="chat-history-inner">
                                {chatHistory.length === 0 ? (
                                    // A small welcome every time an empty chat loads. While the first-run
                                    // tour is about to start (or the guide is writing), stay blank so the
                                    // guide's own welcome doesn't compete with it.
                                    (tourPending || guideBusy) ? null : (
                                        <div className="empty-chat-state chat-welcome">
                                            <h3>👋 What are you working on today?</h3>
                                            <p>{isBaseline
                                                ? 'Share your research idea, or ask anything about it.'
                                                : 'Share your research idea, or type “/” to use a thinking move.'}</p>
                                        </div>
                                    )
                                ) : (
                                    chatHistory.map((msg) => {
                                        const showTyping = (isLoading || guideBusy) && msg.role === 'assistant' && !msg.content.trim() && !msg.html && !msg.plainText;
                                        return (
                                            <ChatMessageItem
                                                key={msg.id}
                                                msg={msg}
                                                sessionRefs={sessionRefs}
                                                showTyping={showTyping}
                                                statusText={showTyping ? statusText : ''}
                                                copied={copiedId === msg.id}
                                                added={addedId === msg.id}
                                                isTarget={targetMessageId === msg.id}
                                                synthesizeSelecting={synthesizeSelecting}
                                                synthSelected={synthesizeSelecting && isSynthSelected(msg.id)}
                                                tourHighlight={tourActive && synthesizeSelecting}
                                                isBaseline={isBaseline}
                                                showEditorEntrance={SHOW_EDITOR_ENTRANCE}
                                                actions={messageActions}
                                            />
                                        );
                                    })
                                )}

                                {tourActive && !busy && (() => {
                                    const last = chatHistory[chatHistory.length - 1];
                                    if (!last || !last.intro || last.role !== 'assistant') return null;
                                    const chips = last.introChips || [];
                                    const tries = last.introTry || [];
                                    const ideas = last.introIdeas || [];
                                    const asks = last.introAsks || [];
                                    if (!chips.length && !tries.length && !ideas.length && !asks.length) return null;
                                    return (
                                        <div className="tour-chips">
                                            {tries.map(k => {
                                                const key = (k === 'think-outside-the-box' ? 'thinkOutsideBox' : k) as FunctionType;
                                                const sk = skillByKey[key];
                                                if (!sk) return null;
                                                return (
                                                    <button key={k} className="tour-chip tour-try" style={{ borderColor: sk.color }} onClick={() => tourTry(k)}>
                                                        <span className="tour-dot" style={{ background: sk.color }} /> Try /{sk.label}
                                                    </button>
                                                );
                                            })}
                                            {asks.map(a => <button key={a.label} className="tour-chip tour-ask" title={a.prompt} onClick={() => tourAsk(a)}>✍️ {a.label}</button>)}
                                            {ideas.map(i => <button key={i.title} className="tour-chip tour-idea" title={i.body} onClick={() => tourIdea(i)}>💡 {i.title}</button>)}
                                            {chips.map(c => <button key={c} className="tour-chip" onClick={() => tourChip(c)}>{c}</button>)}
                                        </div>
                                    );
                                })()}
                                {/* Inter-block waiting indicator — hidden while the empty
                                    placeholder bubble is already showing its typing dots */}
                                {isBackendWaiting && replyTabRef.current === activeTabId && !showingPlaceholderTyping && (
                                    <div className="chat-message-row assistant" style={{ marginBottom: 0 }}>
                                        <div className={`chat-bubble assistant ${statusText ? '' : 'typing-indicator'}`}>
                                            {loadingIndicator}
                                        </div>
                                    </div>
                                )}
                                <div ref={chatEndRef} />
                              </div>
                            </div>

                            <div className="chat-input-area"><div className="chat-composer">
                                {slashMode ? (
                                    <ScaffoldSlashComposer
                                        armedSkill={armedSkill}
                                        chatInput={chatInput}
                                        onChatInput={setChatInput}
                                        busy={busy}
                                        noConversation={noConversation}
                                        configFor={configFor}
                                        skillOptions={skillOptions}
                                        skillTheories={skillTheories}
                                        onSelectSkill={selectSlashSkill}
                                        onClearSkill={clearSlashSkill}
                                        patchConfig={patchConfig}
                                        onGenerateOptions={slashGenerate}
                                        onRegenerate={slashRegenerate}
                                        onPickConcept={slashPickConcept}
                                        onDecomposeMore={slashDecomposeMore}
                                        targetSnippet={targetMessageId
                                            ? ((chatHistory.find(m => m.id === targetMessageId)?.plainText
                                                || chatHistory.find(m => m.id === targetMessageId)?.content || '').trim() || null)
                                            : null}
                                        targetId={targetMessageId}
                                        onClearTarget={() => setTargetMessageId(null)}
                                        onSend={handleSend}
                                        textareaRef={textareaRef}
                                        elaborateGuide={elabGuide}
                                        decomposeGuide={decompGuide}
                                        tourActive={tourActive}
                                    />
                                ) : (<>
                                {/* Scaffolds are invoked by typing "/" in the composer: the picker
                                    arms the chosen scaffold and opens its config panel, exactly like
                                    the old chip click (armSkill). No breadcrumb / inline / cascade. */}
                                {!isBaseline && pickerOpen && (
                                    <ScaffoldPickerMenu
                                        flatSkills={pickerSkills}
                                        highlightIndex={pickerHi}
                                        onHighlight={setPickerHi}
                                        onPick={pickScaffold}
                                        filter={pickerFilter}
                                    />
                                )}

                                {!isBaseline && noConversation && (
                                    <div className="skill-target-chip">
                                        <MessageSquare size={11} /> Start the conversation first to use a scaffold
                                    </div>
                                )}

                                {!isBaseline && targetMessageId && (
                                    <div className="skill-target-chip">
                                        <Crosshair size={11} /> Targeting a message
                                        <button className="btn-icon" onClick={() => setTargetMessageId(null)} title="Clear target"><X size={11} /></button>
                                    </div>
                                )}

                                <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-end', position: 'relative' }}>
                                    <textarea
                                        ref={textareaRef}
                                        value={chatInput}
                                        onChange={onChipComposerChange}
                                        onKeyDown={onChipComposerKeyDown}
                                        placeholder={isBaseline
                                            ? 'Type a message...'
                                            : armedSkill ? `${skillByKey[armedSkill].label} — type a message or just send…` : 'Type a message, or “/” for a scaffold…'}
                                        rows={1}
                                        style={{
                                            flex: 1,
                                            border: '1px solid #cbd5e1',
                                            borderRadius: '8px',
                                            padding: '11px 12px',
                                            fontSize: '14px',
                                            lineHeight: '20px',
                                            resize: 'none',
                                            fontFamily: 'inherit',
                                            minHeight: '44px',
                                            maxHeight: '150px',
                                            boxSizing: 'border-box',
                                            overflowY: 'auto'
                                        }}
                                        disabled={busy}
                                    />
                                    <button
                                        onClick={() => handleSend()}
                                        disabled={(!chatInput.trim() && armedSkills.length === 0) || busy}
                                        style={{
                                            background: armedSkills.length ? skillByKey[armedSkills[0]].color : '#3b82f6',
                                            color: 'white',
                                            border: 'none',
                                            borderRadius: '8px',
                                            padding: '0 16px',
                                            cursor: ((!chatInput.trim() && armedSkills.length === 0) || busy) ? 'not-allowed' : 'pointer',
                                            opacity: ((!chatInput.trim() && armedSkills.length === 0) || busy) ? 0.6 : 1,
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            height: '44px',
                                            minHeight: '44px',
                                            boxSizing: 'border-box',
                                            flexShrink: 0
                                        }}
                                    >
                                        <Send size={18} />
                                    </button>
                                </div>
                                </>)}
                            </div>
                        </div>
                </>)}
            </div>{/* chat-main */}

            {/* Floating right config card — chips mode only (slash mode is panel-free;
                every target step lives in the composer). Mirrors the editor's panel. */}
            {!isBaseline && !slashMode && popoverSkill && (
                <aside className="chat-config-card">
                    <div className="annotation-header" style={{ borderLeftColor: skillByKey[popoverSkill].color }}>
                        <div className="annotation-header-top">
                            <div className="annotation-type-badge" style={{ background: skillByKey[popoverSkill].color }}>
                                {skillByKey[popoverSkill].label}
                            </div>
                            <button className="btn-icon" onClick={closeConfig} title="Close"><X size={14} /></button>
                        </div>
                        <p className="annotation-fn-desc">{skillByKey[popoverSkill].description}</p>
                    </div>
                    {/* For frame/decompose, before options are generated, show the
                        two-step guided flow (highlight a passage → generate options)
                        in place of the config; once options exist, show the cards. */}
                    {(popoverSkill === 'frame' || popoverSkill === 'decompose') && !skillOptions[popoverSkill] ? (
                        <div className="scaffold-guide" style={{ '--fn-color': skillByKey[popoverSkill].color } as CSSProperties}>
                            <div className={`scaffold-guide-step${guideFocus ? ' done' : ''}`}>
                                <span className="scaffold-guide-num">1</span>
                                <span><Highlighter size={12} /> Highlight the passage in a message to {skillByKey[popoverSkill].label.toLowerCase()}.</span>
                            </div>
                            {guideFocus && (
                                <div className="scaffold-guide-selected" title={guideFocus}>
                                    “{guideFocus.length > 90 ? guideFocus.slice(0, 90) + '…' : guideFocus}”
                                </div>
                            )}
                            <div className={`scaffold-guide-step${guideFocus ? '' : ' pending'}`}>
                                <span className="scaffold-guide-num">2</span>
                                <button
                                    className="btn-sm scaffold-guide-gen"
                                    disabled={!guideFocus || guideLoading}
                                    onClick={() => generateGuideOptions(popoverSkill)}
                                >
                                    {guideLoading
                                        ? <><Loader2 size={12} className="spin" /> Generating…</>
                                        : `${popoverSkill === 'frame' ? 'Generate framings' : 'Find key concepts'}`}
                                </button>
                            </div>
                        </div>
                    ) : (
                        <ScaffoldConfig
                            functionType={popoverSkill}
                            config={configFor(popoverSkill)}
                            options={skillOptions[popoverSkill]}
                            theoreticalFrameworks={skillTheories[popoverSkill]}
                            onFrameworksChange={(fw) => setSkillTheories(prev => ({ ...prev, [popoverSkill]: fw }))}
                            selectedText={targetContent({ recentDefault: true }).description}
                            tabId={activeTabId}
                            onConfigChange={(patch) => patchConfig(popoverSkill, patch)}
                            onOptionsChange={(opts) => setSkillOptions(prev => ({ ...prev, [popoverSkill]: opts }))}
                            sources={chatHistory.filter(m => m.role === 'assistant' && m.content.trim())
                                .map(m => ({ id: m.id, functionType: m.skill || 'elaborate', selectedText: '', output: m.content }))}
                            externalSelection={popoverSkill === 'synthesize'}
                            selectionHint="Select messages in the chat to synthesize (use “Select to synthesize” on a message)."
                            onRemoveSource={(id) => patchConfig('synthesize', { sourceItems: synthSourceItems().filter(s => s.id !== id) })}
                        />
                    )}
                </aside>
            )}
        </div>
    );
}
