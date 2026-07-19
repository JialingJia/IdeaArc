import { useState, useRef, useEffect, useMemo } from 'react';
import type { CSSProperties } from 'react';
import { Send, Copy, Check, MessageSquare, Settings2, X, Crosshair, Plus, Square, ListOrdered, Highlighter, Loader2, HelpCircle, Trash2, FileText, FilePlus, Download } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { TutorialView } from './TutorialView';
import { ExampleMenu } from './ExampleMenu';
import { exampleToPlainText, exampleToHtml, type ExampleIdea } from '../data/exampleIdeas';
import { v4 as uuidv4 } from 'uuid';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useEditorStore } from '../store/useEditorStore';
import { transformCitationsToMarkdownLinks, citeLinksFromHtml, mergeReferences, transformCitations, markdownToHtml, stripLegacyRefsBlocks, filterCitedReferences, visibleText } from '../utils';
import type { RefEntry, FunctionType, AnnotationConfig, PlanStep, SynthSource } from '../types';
import { metricsForSets } from '../types';
import { DIVERGENT_SKILLS, CONVERGENT_SKILLS, skillByKey, GROUP_LABELS } from '../skills';
import { ScaffoldConfig } from './scaffoldConfig';
import { ChatPlanPreview } from './ChatPlanPreview';
import { useChatPipeline, type Idea } from '../hooks/useChatPipeline';
import { useUiStore } from '../store/useUiStore';
import { apiFetch } from '../services/api';
import { purgeSession, recordSessionTurns, type SessionTurn } from '../services/session';
import { logUserInput, logOutputRender, logFinalContent, downloadLogs } from '../services/logger';

interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** Structured references returned from the backend for this message */
    refsStructured?: RefEntry[];
    /** Which skill produced this message (for a labeled badge on the bubble). */
    skill?: FunctionType;
    /** Pre-rendered HTML body (scaffold result); rendered instead of markdown,
        with `content` used as the optional "what I did" preamble. Set for both
        the sequence flow (per-step sectionHtml) and single-scaffold results. */
    html?: string;
    /** Plain-text form of an html scaffold body, used for the Copy button and
        study logging (the visible `content` rationale may be empty). */
    plainText?: string;
}

// Multi-skill sequences (backend planner → plan preview → approve → run) are
// turned off: users arm exactly one scaffold at a time. Flip to true to restore.
const SEQUENCE_MODE_ENABLED = false;

// When no message is explicitly targeted, a scaffold grounds on the last few
// conversation turns (both sides) instead of the static editor document, so it
// builds on what was just discussed.
const RECENT_CONTEXT_MESSAGES = 6;

// Default config for a freshly-armed skill (mirrors the annotation store's
// defaultConfig so the editor and chat start scaffolds from the same state).
function defaultSkillConfig(type: FunctionType): AnnotationConfig {
    switch (type) {
        case 'frame':           return { type: 'frame', selectedIndex: -1, refinement: '' };
        case 'associate':       return { type: 'associate', seed: '' };
        case 'thinkOutsideBox': return { type: 'thinkOutsideBox', seed: '' };
        case 'elaborate':       return { type: 'elaborate', motivation: '', paperIds: [], paperObjects: [] };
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

export function BaselineChat({ isBaseline = false }: { isBaseline?: boolean }) {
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
        addTab({ id, title: 'New chat', content: '', historyCursor: null });
        setActiveTab(id);
    };
    // Load a ready-made example idea into a fresh conversation (tool-learning phase),
    // seeded as a single user message — reads as the participant's own idea, enables the
    // scaffold chips, and fires no AI call. Written to the tab's history key BEFORE the
    // switch so the tab-change load effect reads it back instead of overwriting it.
    const loadExample = (e: ExampleIdea) => {
        const id = uuidv4();
        const msg: ChatMessage = {
            id: Date.now().toString(),
            role: 'user',
            content: exampleToPlainText(e),
        };
        localStorage.setItem(historyKey(id), JSON.stringify([msg]));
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

    // Tracks which tab the in-state chatHistory currently belongs to, so the save
    // effect never writes one tab's transcript into another's key during a switch.
    const loadedTabRef = useRef<string | null | undefined>(activeTabId);
    const [chatHistory, setChatHistory] = useState<ChatMessage[]>(() => loadHistory(activeTabId));

    const [chatInput, setChatInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [addedId, setAddedId] = useState<string | null>(null);
    const [isBackendWaiting, setIsBackendWaiting] = useState(false);
    // Armed skills steer the NEXT send. ONE armed skill → single-scaffold behavior
    // (config via the gear popover). TWO OR MORE → the sequence flow: the backend
    // plans an ordered pipeline the user previews/approves. Arming persists until
    // re-clicked. Empty = plain chat.
    //
    // SEQUENCE_MODE_ENABLED gates the multi-skill planner. While false, arming is
    // single-select (a new pick replaces the previous one), so armedSkills never
    // reaches length ≥ 2 and the planner flow below stays dormant.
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

    // --- Scaffold sequence (human-in-the-loop pipeline) state ---
    const pipeline = useChatPipeline();
    const [pendingPlan, setPendingPlan] = useState<PlanStep[] | null>(null);
    const [sequenceIdea, setSequenceIdea] = useState<Idea | null>(null);
    // Which plan step's config modal is open (floating card on the right).
    const [configuringStepId, setConfiguringStepId] = useState<string | null>(null);
    const [isPlanning, setIsPlanning] = useState(false);
    const [isSequenceRunning, setIsSequenceRunning] = useState(false);
    // Loading state for the guided frame/decompose option generation (step 2).
    const [guideLoading, setGuideLoading] = useState(false);
    const busy = isLoading || isPlanning || isSequenceRunning;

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
        const next = SEQUENCE_MODE_ENABLED
            ? (willArm ? [...armedSkills, key] : armedSkills.filter(k => k !== key))
            : (willArm ? [key] : []);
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
        if (next.length === 1) {
            if (key === 'frame' || key === 'decompose') {
                // Option-card scaffolds: the framings/domains must be generated FROM
                // the user's focus, so don't pre-generate on arm. Reset any stale
                // focus/options so the guided flow starts at step 1, then open the
                // config modal — the guide (highlight → generate) lives inside it.
                patchConfig(key, { focus: '', selectedIndex: -1, selectedConcepts: [] });
                setSkillOptions(prev => { const n = { ...prev }; delete n[key]; return n; });
                setSkillTheories(prev => { const n = { ...prev }; delete n[key]; return n; });
                setPopoverSkill(key);
            } else {
                // Other single scaffolds have no pre-generation — open the config now.
                setPopoverSkill(key);
            }
        } else {
            // Sequence mode (≥2 skills): configs are edited in the plan preview card,
            // so close the single-scaffold popover.
            setPopoverSkill(null);
        }
    };

    // Closing the config card also disarms its chip: the card is the only way to
    // configure a single scaffold, so dismissing it means abandoning the scaffold.
    const closeConfig = () => {
        const key = popoverSkill;
        setPopoverSkill(null);
        if (!key) return;
        armedSkillsRef.current = [];
        setArmedSkills([]);
    };

    const chatEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const tokenQueueRef = useRef<string[]>([]);
    const streamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isStreamActiveRef = useRef(false);

    // Citations are resolved against the *entire session's* references, not just
    // the message that introduced them. A follow-up like "shorten the above into
    // one paragraph" re-cites papers without re-running search, so its own
    // refsStructured is empty — but the paperIds still resolve from earlier
    // messages. Merging keeps inline citations clickable in chat and intact on
    // Apply to Editor. Derived from chatHistory so it survives reloads.
    const sessionRefs = useMemo<RefEntry[]>(() => {
        let acc: RefEntry[] = [];
        for (const m of chatHistory) {
            if (m.refsStructured && m.refsStructured.length) {
                acc = mergeReferences(acc, m.refsStructured);
            }
        }
        return acc;
    }, [chatHistory]);

    // Swap the visible transcript when the active tab changes.
    useEffect(() => {
        loadedTabRef.current = activeTabId;
        setChatHistory(loadHistory(activeTabId));
    }, [activeTabId]);

    useEffect(() => {
        // Only persist once chatHistory belongs to the current tab, so a tab switch
        // doesn't overwrite the new tab's stored history with the previous one.
        if (!activeTabId || loadedTabRef.current !== activeTabId) return;
        try {
            localStorage.setItem(historyKey(activeTabId), JSON.stringify(chatHistory));
        } catch (err) {
            // A full localStorage must not take down the chat: the transcript stays
            // in memory for this session, and the research record lives in the
            // IndexedDB event log, not here.
            console.error('Could not persist chat history for this tab:', err);
        }
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatHistory, activeTabId]);

    const handleClearChat = async () => {
        if (window.confirm('Clear this chat? This will erase the message history and the knowledge graph for this idea.')) {
            setChatHistory([]);
            localStorage.removeItem(historyKey(activeTabId));
            // A scaffold armed against a message that no longer exists would
            // otherwise run on a dangling target.
            setArmedSkills([]);
            setPopoverSkill(null);
            setSkillConfigs({});
            setSkillOptions({});
            setTargetMessageId(null);
            setPendingPlan(null);
            setSequenceIdea(null);
            setConfiguringStepId(null);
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
        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
            textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 150)}px`;
        }
    };

    // The idea/context a scaffold operates on: the picked target message if any,
    // otherwise the running conversation is grounded by the backend session.
    // Resolve the { title, description } a chat action grounds on. With an explicit
    // target message, that message is the idea. Without one, `recentDefault` decides
    // the fallback: scaffolds ground on the recent conversation (the last few turns),
    // while plain baseline_chat keeps grounding on the editor document.
    const targetContent = ({ recentDefault = false }: { recentDefault?: boolean } = {}) => {
        // Scaffold result bubbles keep their text in plainText and leave content empty
        // (sequence steps put only the rationale there), so prefer plainText.
        const messageText = (m: ChatMessage) => (m.plainText?.trim() || m.content || '').trim();
        const title = activeTab?.title || '';

        // Explicit target → ground on that single message.
        const target = targetMessageId ? chatHistory.find(m => m.id === targetMessageId) : null;
        if (target) {
            return { title, description: messageText(target) || activeTab?.content || '' };
        }

        if (recentDefault) {
            // No target → ground on the recent conversation: the last few turns
            // (both sides), instead of the static editor document.
            const recent = chatHistory
                .map(m => ({ role: m.role, text: messageText(m) }))
                .filter(m => m.text)
                .slice(-RECENT_CONTEXT_MESSAGES)
                .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`)
                .join('\n\n');
            if (recent) return { title, description: recent };
        }
        return { title, description: activeTab?.content || '' };
    };

    // Scaffold results are rendered as cards rather than streamed, so /api/agent and
    // /api/pipeline/execute never write them to the backend session history. Mirror
    // them in — tagged with the scaffold that produced them — so a later plain-chat
    // turn builds on the result instead of talking past it.
    const recordScaffoldTurn = (key: FunctionType, userText: string, resultText: string) =>
        recordSessionTurns(activeTabId, [
            { role: 'user', content: userText },
            { role: 'assistant', content: `[${skillByKey[key].label} scaffold result]\n\n${resultText}` },
        ]);

    // Entry point for the send button / Enter key. Prose skills (and plain chat)
    // stream; option-card / config-card skills run a structured backend call and
    // render a result card. See src/skills.ts for the per-skill interaction.
    const handleSend = () => {
        if (busy) return;
        // Two or more armed skills → plan an ordered sequence (preview → approve → run).
        if (SEQUENCE_MODE_ENABLED && armedSkills.length >= 2) {
            startSequence();
            return;
        }
        const skill = armedSkill ? skillByKey[armedSkill] : null;
        if (skill) {
            runStructuredSkill(armedSkill!);
        } else {
            sendChatMessage();
        }
    };

    // --- Sequence flow: build an idea from the conversation + typed context, ask the
    // backend to plan a hard-constrained pipeline over the armed skills, and show the
    // approval card. Execution streams one result bubble per step (see approveSequence).
    const startSequence = async () => {
        const typed = chatInput.trim();
        const transcript = chatHistory
            .filter(m => m.content.trim())
            .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
            .join('\n\n');
        const description = [transcript, typed && `Additional direction: ${typed}`]
            .filter(Boolean).join('\n\n---\n\n') || activeTab?.content || typed;
        const idea: Idea = { title: activeTab?.title || 'Untitled', description };

        const label = armedSkills.map(k => skillByKey[k].label).join(' · ');
        const displayText = typed ? `${typed}\n\n_(sequence: ${label})_` : `Plan a sequence: ${label}`;
        setChatHistory(prev => [...prev, { id: Date.now().toString(), role: 'user', content: displayText }]);
        logUserInput(activeTabId, activeTab?.title || '', {
            query: displayText,
            scaffold: armedSkills.join(', '),
            scaffoldAction: armedSkills.map(k => ({ skill: k, config: configFor(k) })),
        });
        void recordSessionTurns(activeTabId, [{ role: 'user', content: displayText }]);
        setChatInput('');
        if (textareaRef.current) textareaRef.current.style.height = 'auto';

        setSequenceIdea(idea);
        setIsPlanning(true);
        try {
            const steps = await pipeline.plan(idea, armedSkills, activeTabId);
            if (!steps.length) {
                setChatHistory(prev => [...prev, { id: (Date.now() + 1).toString(), role: 'assistant', content: '*(Could not plan a sequence — try again or adjust your selection.)*' }]);
            } else {
                setPendingPlan(steps);
            }
        } catch (err) {
            console.error('Sequence planning failed:', err);
            setChatHistory(prev => [...prev, { id: (Date.now() + 1).toString(), role: 'assistant', content: '*(Error: failed to plan the sequence)*' }]);
        } finally {
            setIsPlanning(false);
        }
    };

    const approveSequence = async () => {
        if (!pendingPlan || !sequenceIdea) return;
        const steps = pendingPlan;
        setPendingPlan(null);
        setConfiguringStepId(null);
        setIsSequenceRunning(true);
        // Buffered rather than posted per step so the turns land in plan order even
        // though each POST resolves independently.
        const producedTurns: SessionTurn[] = [];
        await pipeline.execute(sequenceIdea, steps, activeTabId, {
            onStep: (out) => {
                setChatHistory(prev => [...prev, {
                    id: out.stepId, role: 'assistant',
                    content: out.rationale, html: out.sectionHtml, plainText: out.plainText,
                    skill: out.functionType, refsStructured: out.refsStructured,
                }]);
                logOutputRender(activeTabId, activeTab?.title || '', {
                    response: out.plainText,
                    resultType: 'scaffolded',
                    scaffold: out.functionType,
                });
                producedTurns.push({
                    role: 'assistant',
                    content: `[${skillByKey[out.functionType].label} scaffold result]\n\n${out.plainText}`,
                });
            },
            onDone: () => setIsSequenceRunning(false),
            onError: (e) => { console.error('Sequence run error:', e); setIsSequenceRunning(false); },
        });
        // Record whatever completed, even if the run errored or was stopped part-way.
        await recordSessionTurns(activeTabId, producedTurns);
        setArmedSkills([]);
        setSequenceIdea(null);
    };

    const cancelSequence = () => { setPendingPlan(null); setSequenceIdea(null); setConfiguringStepId(null); };
    const stopSequence = () => { pipeline.stop(); setIsSequenceRunning(false); };

    // Keep the config modal in sync: close it if its step was removed/reordered out.
    useEffect(() => {
        if (configuringStepId && !(pendingPlan || []).some(s => s.id === configuringStepId)) {
            setConfiguringStepId(null);
        }
    }, [pendingPlan, configuringStepId]);

    // The plan step whose config modal is open, plus its synthesize sources
    // (only steps earlier in the sequence can be combined).
    const configuringStep = pendingPlan?.find(s => s.id === configuringStepId) || null;
    const configuringStepSources = (() => {
        if (!pendingPlan || !configuringStep) return [];
        const idx = pendingPlan.findIndex(s => s.id === configuringStep.id);
        return pendingPlan.slice(0, idx).map(s => ({ id: s.id, functionType: s.functionType, selectedText: s.selectedText || '', output: s.rationale }));
    })();
    const patchPlanStepConfig = (id: string, patch: Record<string, any>) =>
        setPendingPlan(prev => prev ? prev.map(s => s.id === id ? { ...s, config: { ...s.config, ...patch } as AnnotationConfig } : s) : prev);
    const patchPlanStepOptions = (id: string, options: any) =>
        setPendingPlan(prev => prev ? prev.map(s => s.id === id ? { ...s, options } : s) : prev);

    const sendChatMessage = async () => {
        const typed = chatInput.trim();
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
        setChatHistory((prev) => [...prev, userMessage]);
        logUserInput(activeTabId, activeTab?.title || '', {
            query: displayText,
            scaffold: armedSkill ?? undefined,
            scaffoldAction: armedSkill ? configFor(armedSkill) : undefined,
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
        setChatHistory((prev) => [...prev, { id: aiId, role: 'assistant', content: '', skill: armedSkill ?? undefined }]);

        let currentAssistantContent = '';

        // Reset and start word-by-word animation interval
        tokenQueueRef.current = [];
        isStreamActiveRef.current = true;
        setIsBackendWaiting(false);
        let displayedText = '';
        if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
        streamIntervalRef.current = setInterval(() => {
            const queue = tokenQueueRef.current;
            if (queue.length === 0) {
                // Queue is empty — show waiting dots if stream is still open
                if (isStreamActiveRef.current) setIsBackendWaiting(true);
                return;
            }
            setIsBackendWaiting(false);
            // Drain words for smooth appearance
            const batch = queue.splice(0, 3).join('');
            displayedText += batch;
            setChatHistory((prev) =>
                prev.map((msg) =>
                    msg.id === aiId ? { ...msg, content: displayedText } : msg
                )
            );
        }, 30);

        try {
            const res = await apiFetch(`/api/agent/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation,
                    message: userText,
                    sessionId: activeTabId,
                    nodeContent: targetContent(),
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

                if (parsed.token) {
                    setIsBackendWaiting(false);
                    currentAssistantContent += parsed.token;
                    // Split incoming block into words and enqueue
                    const words = parsed.token.split(/(?<=\s)|(?=\s)/);
                    tokenQueueRef.current.push(...words);
                }
                if (parsed.done) {
                    isStreamActiveRef.current = false;
                    setIsBackendWaiting(false);
                    if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);

                    // Capture structured refs from the done event. Stored on the
                    // message and merged into sessionRefs (see useMemo above) so
                    // later messages can resolve the same citations.
                    const refsStructured: RefEntry[] = parsed.refsStructured || [];

                    setChatHistory((prev) =>
                        prev.map((msg) =>
                            msg.id === aiId
                                ? { ...msg, content: currentAssistantContent, refsStructured }
                                : msg
                        )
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
        } catch (error) {
            console.error('Chat failed:', error);
            isStreamActiveRef.current = false;
            setIsBackendWaiting(false);
            if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
            setChatHistory((prev) =>
                prev.map((msg) =>
                    msg.id === aiId
                        ? { ...msg, content: currentAssistantContent + "\n\n*(Error: Failed to fetch response)*" }
                        : msg
                )
            );
        } finally {
            isStreamActiveRef.current = false;
            setTimeout(() => {
                setIsBackendWaiting(false);
                if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
                streamIntervalRef.current = null;
            }, 600);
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
    ): { html: string; citedRefs: RefEntry[] } => {
        const allRefs = mergeReferences(baseRefs, payloadRefs);
        const finish = (built: string) => {
            const html = stripLegacyRefsBlocks(transformCitations(built, allRefs));
            return { html, citedRefs: filterCitedReferences(html, allRefs) };
        };
        if (output == null) return { html: '<p><em>(no output)</em></p>', citedRefs: [] };
        if (typeof output === 'string') return finish(markdownToHtml(output));

        if (skill === 'decompose') {
            const expl = output.explanations || {};
            const concepts: string[] = cfg.selectedConcepts || [];
            const resultText = concepts
                .map(c => (expl[c] ? `**${c}**: ${expl[c]}` : c))
                .join('\n\n');
            return finish(markdownToHtml(resultText));
        }
        if (skill === 'critique') {
            if (Array.isArray(output)) {
                const criteria = metricsForSets(cfg.selectedSets || []);
                const built = output.map((c: any, i: number) => {
                    const critDef = criteria[i];
                    const descHtml = critDef?.description ? `<p><em>${critDef.description}</em></p>` : '';
                    return `<h4>${c.criterion || 'Criterion'}</h4>${descHtml}${markdownToHtml(c.critique || '')}`;
                }).join('');
                return finish(built);
            }
            return finish(markdownToHtml(output?.description || ''));
        }
        if (skill === 'elaborate') {
            const structuredSections = [
                { key: 'problem_statement', heading: 'Problem Statement' },
                { key: 'related_work', heading: 'Related Work' },
                { key: 'proposed_solution', heading: 'Proposed Solution' },
                { key: 'evaluation_plan', heading: 'Evaluation Plan' },
            ];
            let built = markdownToHtml(output.description || '');
            structuredSections.forEach(s => {
                if (output[s.key]) built += `<h4>${s.heading}</h4>${markdownToHtml(output[s.key])}`;
            });
            return finish(built);
        }
        // frame / synthesize / fallback: optional name heading + description body.
        const nameHeading = output.name ? `<p><strong>${output.name}</strong></p>` : '';
        return finish(`${nameHeading}${markdownToHtml(output.description || '')}`);
    };

    // Run an option-card / config-card skill as a single backend call and append
    // the result as an assistant "result card" message.
    const runStructuredSkill = async (key: FunctionType) => {
        const skill = skillByKey[key];
        const cfg = configFor(key) as any;
        const typed = chatInput.trim();
        const { title, description } = targetContent({ recentDefault: true });
        // Frame/decompose ground on the message text the user highlighted in the
        // guided flow (stored as cfg.focus); everything else falls back to the whole
        // idea/conversation. Elaborate/critique/synthesize always use the whole idea.
        const focusText = cfg.focus?.trim?.() || description;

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
            const framings = skillOptions['frame'] || [];
            const chosen = framings[cfg.selectedIndex];
            if (!chosen) return;
            body = {
                operation: 'frame-finalize', selectedText: focusText,
                nodeContent: { title, description },
                userInput: { priorStepOutputs: '' },
                context: { nodeId: activeTabId, selectedFraming: chosen.framing, framingType: chosen.type, refinement: cfg.refinement || '' },
            };
        } else if (key === 'elaborate') {
            body = {
                operation: 'elaborate', nodeContent: { title, description },
                userInput: { articleIds: cfg.paperIds || [], motivation: cfg.motivation || '', selectedText: description },
                context: { nodeId: activeTabId },
            };
        } else if (key === 'critique') {
            const isFreeform = (cfg.freeformPrompt || '').trim().length > 0;
            body = {
                operation: 'critique', selectedText: description,
                nodeContent: { title, description },
                userInput: isFreeform
                    ? { mode: 'freeform', freeformPrompt: cfg.freeformPrompt, selectedText: description }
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
                selectedText: description,
                nodeContent: { title, description },
                userInput: { seed: steer, selectedText: description },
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
                operation: 'synthesize', selectedText: description,
                nodeContent: { title, description },
                userInput: { sourceAnnotations: sources, direction: cfg.direction || '' },
                context: { nodeId: activeTabId },
            };
        }
        if (!body) return;

        const displayText = typed || `${skill.label}`;
        const userMessage: ChatMessage = { id: Date.now().toString(), role: 'user', content: displayText };
        const aiId = (Date.now() + 1).toString();
        setChatHistory(prev => [...prev, userMessage, { id: aiId, role: 'assistant', content: '', skill: key }]);
        logUserInput(activeTabId, activeTab?.title || '', {
            query: displayText,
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
        try {
            const res = await apiFetch('/api/agent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const data = await res.json();
            if (data.graphDelta) useUiStore.getState().setGraphDelta(data.graphDelta);
            const payloadRefs: RefEntry[] = data.payload?.refsStructured || [];
            // Render to section HTML (same path as the sequence flow) so the result
            // bubble gets the skill badge + .chat-step-body styling and author-year
            // citations. The rationale line is omitted for single scaffolds (no plan).
            const { html, citedRefs } = outputToSectionHtml(key, cfg, data.payload?.output, sessionRefs, payloadRefs);
            const plain = visibleText(html);
            // Prefer the frontend-derived cited subset, but fall back to the
            // backend's already-cited payloadRefs — the backend filters refs to
            // the papers actually cited in the output, so this recovers refs
            // whenever the html-based re-filter comes up empty (e.g. a cite mark
            // was stripped) instead of silently dropping them from the panel.
            const msgRefs = citedRefs.length ? citedRefs : payloadRefs;
            setChatHistory(prev => prev.map(m => m.id === aiId ? { ...m, content: '', html, plainText: plain, refsStructured: msgRefs } : m));
            logOutputRender(activeTabId, activeTab?.title || '', {
                response: plain,
                resultType: 'scaffolded',
                scaffold: key,
            });
            await recordScaffoldTurn(key, displayText, plain);
        } catch (err) {
            console.error('Structured skill failed:', err);
            setChatHistory(prev => prev.map(m => m.id === aiId ? { ...m, content: '*(Error: failed to run scaffold)*' } : m));
        } finally {
            setIsBackendWaiting(false);
            setIsLoading(false);
        }
    };

    // Pre-generate options for option-card skills (frame framings, decompose
    // concepts) so the customize popover shows the same pickable cards the editor
    // does. Fired when such a skill's popover opens.
    const ensureOptions = async (key: FunctionType) => {
        if (key !== 'frame' && key !== 'decompose') return;
        if (skillOptions[key]) return;
        const { title, description } = targetContent({ recentDefault: true });
        // Ground the framings/domains on the highlighted message text the user
        // picked in the guided flow (cfg.focus); fall back to the whole idea.
        const focus = (configFor(key) as any).focus?.trim?.() || description;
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
        if (!guideSkill) return;
        const sel = window.getSelection()?.toString().trim();
        if (sel) patchConfig(guideSkill, { focus: sel });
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
    const showingPlaceholderTyping = isLoading && lastMsg?.role === 'assistant' && !lastMsg.content.trim();
    // Cold start (Type A): with no conversation yet, scaffolds have nothing to
    // ground pre-generation on, so the skill chips are disabled until the user
    // has sent at least one message.
    const noConversation = chatHistory.length === 0;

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
                    <span className="chat-header-title"><MessageSquare size={14} /> {activeTab?.title || 'New chat'}</span>
                    {/* Same pair, same order, same icons as the editor toolbar. */}
                    <div className="session-actions">
                        <button
                            className="session-btn"
                            onClick={() => navigate(isBaseline ? '/editor/plain' : '/editor/scaffold')}
                            title="Switch to the editor interface"
                        >
                            <FileText size={14} /> Editor
                        </button>
                        {!isBaseline && (
                            <button
                                className="session-btn"
                                onClick={() => setShowTutorial(v => !v)}
                                title="How the scaffolding functions work"
                            >
                                {showTutorial
                                    ? <><X size={14} /> Close Tutorial</>
                                    : <><HelpCircle size={14} /> Tutorial</>}
                            </button>
                        )}
                        <ExampleMenu onSelect={loadExample} />
                        <button
                            className="session-btn"
                            onClick={async () => {
                                // Snapshot the final idea (the shared editor body) before export.
                                logFinalContent(activeTabId, activeTab?.title || '', activeTab?.content || '');
                                const count = await downloadLogs(activeTabId);
                                if (count === 0) alert('No log data to download for this idea yet.');
                            }}
                            title="Download log data for this idea"
                        >
                            <Download size={14} /> Logs
                        </button>
                        <button
                            className="session-btn session-btn--danger"
                            onClick={handleClearChat}
                            title="Clear this chat (messages, knowledge graph)"
                        >
                            <Trash2 size={14} /> Clear
                        </button>
                    </div>
                </div>

                {showTutorial ? <TutorialView variant="chat" /> : (<>
                            <div className="chat-history" onMouseUp={captureGuideSelection}>
                              <div className="chat-history-inner">
                                {chatHistory.length === 0 ? (
                                    <div className="empty-chat-state">
                                        <p>Start a conversation with the AI assistant.</p>
                                    </div>
                                ) : (
                                    chatHistory.map((msg) => (
                                        <div
                                            key={msg.id}
                                            style={{
                                                alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                                                maxWidth: '85%',
                                                display: 'flex',
                                                flexDirection: 'column',
                                            }}
                                        >
                                            <div className={`chat-bubble ${msg.role} ${isLoading && msg.role === 'assistant' && !msg.content.trim() && !msg.html && !msg.plainText ? 'typing-indicator' : ''} ${synthesizeSelecting && msg.role === 'assistant' && isSynthSelected(msg.id) ? 'synth-selected' : ''}`}>
                                                {isLoading && msg.role === 'assistant' && !msg.content.trim() && !msg.html && !msg.plainText ? (
                                                    <>
                                                        <div className="typing-dot" />
                                                        <div className="typing-dot" />
                                                        <div className="typing-dot" />
                                                    </>
                                                ) : msg.role === 'assistant' && msg.html ? (
                                                    // Scaffold sequence result: rationale preamble + pre-rendered
                                                    // HTML body (citations already linked backend-side).
                                                    <>
                                                        {msg.skill && (
                                                            <span className="chat-step-badge" style={{ background: skillByKey[msg.skill].color }}>
                                                                {skillByKey[msg.skill].label}
                                                            </span>
                                                        )}
                                                        {msg.content && <p className="chat-step-rationale">{msg.content}</p>}
                                                        <div className="chat-step-body" dangerouslySetInnerHTML={{ __html: citeLinksFromHtml(msg.html, sessionRefs) }} />
                                                    </>
                                                ) : msg.role === 'assistant' ? (
                                                    // Streaming reply. Prose scaffolds (Associate / Think Outside
                                                    // the Box) set msg.skill — give them the same skill badge +
                                                    // .chat-step-body card styling as structured result cards;
                                                    // plain chat leaves skill undefined and renders bare.
                                                    <>
                                                        {msg.skill && (
                                                            <span className="chat-step-badge" style={{ background: skillByKey[msg.skill].color }}>
                                                                {skillByKey[msg.skill].label}
                                                            </span>
                                                        )}
                                                        <div className={msg.skill ? 'chat-step-body' : undefined}>
                                                            <ReactMarkdown
                                                                remarkPlugins={[remarkGfm]}
                                                                components={{
                                                                    a: ({ node, ...props }) => (
                                                                        <a {...props} target="_blank" rel="noopener noreferrer" />
                                                                    )
                                                                }}
                                                            >
                                                                {transformCitationsToMarkdownLinks(msg.content, sessionRefs)}
                                                            </ReactMarkdown>
                                                        </div>
                                                    </>
                                                ) : (
                                                    msg.content
                                                )}
                                            </div>

                                            {msg.role === 'assistant' && (msg.content || msg.plainText) && (
                                                <div style={{ display: 'flex', gap: '8px', marginTop: '6px', paddingLeft: '4px' }}>
                                                    <button
                                                        onClick={() => handleCopy(msg.id, msg.content || msg.plainText || '')}
                                                        style={{
                                                            display: 'flex', alignItems: 'center', gap: '4px',
                                                            background: 'none', border: '1px solid #e2e8f0',
                                                            borderRadius: '4px', padding: '4px 8px',
                                                            fontSize: '11px', color: '#64748b', cursor: 'pointer',
                                                            transition: 'all 0.2s', backgroundColor: copiedId === msg.id ? '#f0fdf4' : 'transparent',
                                                            borderColor: copiedId === msg.id ? '#bbf7d0' : '#e2e8f0'
                                                        }}
                                                        title="Copy to clipboard"
                                                    >
                                                        {copiedId === msg.id ? <Check size={12} color="#16a34a" /> : <Copy size={12} />}
                                                        {copiedId === msg.id ? 'Copied' : 'Copy'}
                                                    </button>
                                                    <button
                                                        onClick={() => handleAddToEditor(msg)}
                                                        style={{
                                                            display: 'flex', alignItems: 'center', gap: '4px',
                                                            background: 'none', border: '1px solid #e2e8f0',
                                                            borderRadius: '4px', padding: '4px 8px',
                                                            fontSize: '11px', color: '#64748b', cursor: 'pointer',
                                                            transition: 'all 0.2s', backgroundColor: addedId === msg.id ? '#f0fdf4' : 'transparent',
                                                            borderColor: addedId === msg.id ? '#bbf7d0' : '#e2e8f0'
                                                        }}
                                                        title="Append this message to the editor document"
                                                    >
                                                        {addedId === msg.id ? <Check size={12} color="#16a34a" /> : <FilePlus size={12} />}
                                                        {addedId === msg.id ? 'Added' : 'Add to editor'}
                                                    </button>
                                                    {!isBaseline && (
                                                    <button
                                                        onClick={() => setTargetMessageId(targetMessageId === msg.id ? null : msg.id)}
                                                        style={{
                                                            display: 'flex', alignItems: 'center', gap: '4px',
                                                            background: 'none', border: '1px solid #e2e8f0',
                                                            borderRadius: '4px', padding: '4px 8px',
                                                            fontSize: '11px', color: '#64748b', cursor: 'pointer',
                                                            transition: 'all 0.2s', backgroundColor: targetMessageId === msg.id ? '#eff6ff' : 'transparent',
                                                            borderColor: targetMessageId === msg.id ? '#bfdbfe' : '#e2e8f0'
                                                        }}
                                                        title="Use this message as the target for the next scaffold"
                                                    >
                                                        <Crosshair size={12} color={targetMessageId === msg.id ? '#2563eb' : undefined} />
                                                        {targetMessageId === msg.id ? 'Target' : 'Use as target'}
                                                    </button>
                                                    )}
                                                    {!isBaseline && synthesizeSelecting && (() => {
                                                        const sel = isSynthSelected(msg.id);
                                                        return (
                                                            <button
                                                                onClick={() => toggleSynthSource(msg)}
                                                                style={{
                                                                    display: 'flex', alignItems: 'center', gap: '4px',
                                                                    background: 'none', borderRadius: '4px', padding: '4px 8px',
                                                                    fontSize: '11px', cursor: 'pointer', transition: 'all 0.2s',
                                                                    border: `1px solid ${sel ? '#f9a8d4' : '#e2e8f0'}`,
                                                                    backgroundColor: sel ? '#fdf2f8' : 'transparent',
                                                                    color: sel ? '#db2777' : '#64748b',
                                                                }}
                                                                title="Select this message as a synthesize source"
                                                            >
                                                                <Check size={12} color={sel ? '#db2777' : undefined} />
                                                                {sel ? 'Selected' : 'Select to synthesize'}
                                                            </button>
                                                        );
                                                    })()}
                                                </div>
                                            )}
                                        </div>
                                    ))
                                )}

                                {/* Inter-block waiting indicator — hidden while the empty
                                    placeholder bubble is already showing its typing dots */}
                                {isBackendWaiting && !showingPlaceholderTyping && (
                                    <div className="chat-message-row assistant" style={{ marginBottom: 0 }}>
                                        <div className="chat-bubble assistant typing-indicator">
                                            <div className="typing-dot" />
                                            <div className="typing-dot" />
                                            <div className="typing-dot" />
                                        </div>
                                    </div>
                                )}

                                {/* Sequence planning indicator */}
                                {isPlanning && (
                                    <div className="chat-message-row assistant">
                                        <div className="chat-bubble assistant" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#64748b' }}>
                                            <ListOrdered size={15} /> Planning a scaffold sequence…
                                        </div>
                                    </div>
                                )}

                                {/* Human-in-the-loop approval card for the planned sequence */}
                                {pendingPlan && (
                                    <ChatPlanPreview
                                        steps={pendingPlan}
                                        onChange={setPendingPlan}
                                        onConfigure={(id) => setConfiguringStepId(prev => prev === id ? null : id)}
                                        configuringId={configuringStepId}
                                        onApprove={approveSequence}
                                        onCancel={cancelSequence}
                                        isExecuting={isSequenceRunning}
                                    />
                                )}

                                {/* Running the approved sequence — offer a Stop control */}
                                {isSequenceRunning && (
                                    <div className="chat-message-row assistant">
                                        <button className="chat-stop-btn" onClick={stopSequence}>
                                            <Square size={12} /> Stop sequence
                                        </button>
                                    </div>
                                )}
                                <div ref={chatEndRef} />
                              </div>
                            </div>

                            <div className="chat-input-area"><div className="chat-composer">
                                {/* Skill bar — two groups (divergent / convergent), from src/skills.ts.
                                    Hidden entirely in the plain (baseline) condition, leaving a bare
                                    AI chat with no scaffolds. */}
                                {!isBaseline && (
                                <div className="skill-bar">
                                    {[{ label: GROUP_LABELS.divergent, skills: DIVERGENT_SKILLS }, { label: GROUP_LABELS.convergent, skills: CONVERGENT_SKILLS }].map(group => (
                                        <div key={group.label} className="skill-group">
                                            <span className="skill-group-label">{group.label}</span>
                                            {group.skills.map(s => {
                                                const armed = armedSkills.includes(s.key);
                                                return (
                                                    <button
                                                        key={s.key}
                                                        className={`skill-chip${armed ? ' armed' : ''}`}
                                                        style={{ '--fn-color': s.color } as CSSProperties}
                                                        disabled={noConversation}
                                                        title={noConversation
                                                            ? 'Start the conversation first, then apply a scaffold'
                                                            : `${s.label} — ${s.description}`}
                                                        onClick={() => armSkill(s.key)}
                                                    >
                                                        {s.label}
                                                        {/* Inline gear only in single-scaffold mode; multi-select
                                                            configs are edited in the sequence preview card. The
                                                            gear reopens the config modal (which holds the guided
                                                            flow for frame/decompose before options exist). */}
                                                        {armed && armedSkills.length === 1 && (
                                                            <span
                                                                className="skill-chip-gear"
                                                                onClick={(e) => { e.stopPropagation(); if (popoverSkill === s.key) closeConfig(); else setPopoverSkill(s.key); }}
                                                                title="Customize"
                                                            >
                                                                <Settings2 size={12} />
                                                            </span>
                                                        )}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    ))}
                                </div>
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

                                {SEQUENCE_MODE_ENABLED && armedSkills.length >= 2 && (
                                    <div className="skill-target-chip">
                                        <ListOrdered size={11} /> Sequence: {armedSkills.map(k => skillByKey[k].label).join(' · ')} — add context &amp; send to plan
                                    </div>
                                )}

                                <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-end', position: 'relative' }}>
                                    <textarea
                                        ref={textareaRef}
                                        value={chatInput}
                                        onChange={handleTextareaChange}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter' && !e.shiftKey) {
                                                e.preventDefault();
                                                handleSend();
                                            }
                                        }}
                                        placeholder={isBaseline
                                            ? 'Type a message...'
                                            : SEQUENCE_MODE_ENABLED && armedSkills.length >= 2
                                            ? 'Add context (optional) and send to plan the sequence…'
                                            : armedSkill ? `${skillByKey[armedSkill].label} — type a message or just send…` : 'Type a message...'}
                                        style={{
                                            flex: 1,
                                            border: '1px solid #cbd5e1',
                                            borderRadius: '8px',
                                            padding: '12px',
                                            fontSize: '14px',
                                            resize: 'none',
                                            fontFamily: 'inherit',
                                            minHeight: '44px',
                                            height: '44px',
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
                            </div>
                        </div>
                </>)}
            </div>{/* chat-main */}

            {/* Floating right config card — opened only via the gear on an armed
                chip. Mirrors the editor's Configure panel layout. */}
            {!isBaseline && popoverSkill && (
                <aside className="chat-config-card">
                    <div className="annotation-header" style={{ borderLeftColor: skillByKey[popoverSkill].color }}>
                        <div className="annotation-header-top">
                            <div className="annotation-type-badge" style={{ background: skillByKey[popoverSkill].color }}>
                                {skillByKey[popoverSkill].label}
                            </div>
                            <button className="btn-icon" onClick={closeConfig} title="Close"><X size={14} /></button>
                        </div>
                        <p className="annotation-fn-desc">{skillByKey[popoverSkill].description}</p>
                        <p className="scaffold-config-theory">{skillByKey[popoverSkill].theoryRoot}</p>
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

            {/* Floating config modal for a PLAN STEP (sequence preview). Same
                floating card as the single-scaffold popover; edits patch the
                pending plan. Height is content-driven, capped at the viewport. */}
            {!isBaseline && configuringStep && (
                <aside className="chat-config-card">
                    <div className="annotation-header" style={{ borderLeftColor: skillByKey[configuringStep.functionType].color }}>
                        <div className="annotation-header-top">
                            <div className="annotation-type-badge" style={{ background: skillByKey[configuringStep.functionType].color }}>
                                {skillByKey[configuringStep.functionType].label}
                            </div>
                            <button className="btn-icon" onClick={() => setConfiguringStepId(null)} title="Close"><X size={14} /></button>
                        </div>
                        <p className="annotation-fn-desc">{skillByKey[configuringStep.functionType].description}</p>
                        <p className="scaffold-config-theory">{skillByKey[configuringStep.functionType].theoryRoot}</p>
                    </div>
                    <ScaffoldConfig
                        functionType={configuringStep.functionType}
                        config={configuringStep.config}
                        options={configuringStep.options}
                        selectedText={configuringStep.selectedText || targetContent({ recentDefault: true }).description}
                        tabId={activeTabId}
                        onConfigChange={(patch) => patchPlanStepConfig(configuringStep.id, patch)}
                        onOptionsChange={(opts) => patchPlanStepOptions(configuringStep.id, opts)}
                        sources={configuringStepSources}
                    />
                </aside>
            )}
        </div>
    );
}
