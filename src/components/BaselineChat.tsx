import { Fragment, useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { Send, MessageSquare, X, Plus, HelpCircle, Trash2, FileText, Download, RotateCcw, Lightbulb, ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { TutorialView } from './TutorialView';
import { paragraphEnds, paragraphDelay, longRunEnd } from '../services/paragraphReveal';
import { streamIntro, parseIntro, INTRO_SEEN_KEY, TOUR_TAB_KEY, type IntroTurn } from '../services/introStream';
import { HeaderMenu, HeaderMenuItem } from './HeaderMenu';
import { EXAMPLE_IDEAS, exampleToPlainText, exampleToHtml, type ExampleIdea } from '../data/exampleIdeas';
import { v4 as uuidv4 } from 'uuid';
import { ChatMessageItem, liveRevealIds, type ChatMessage, type ChatMessageActions } from './ChatMessageItem';
import { useEditorStore } from '../store/useEditorStore';
import { filterCitedReferences, mergeReferences, transformCitations, markdownToHtml, visibleText } from '../utils';
import type { RefEntry, FunctionType, SynthSource } from '../types';
import { skillByKey } from '../skills';
import { ScaffoldSwitch } from './ScaffoldSwitch';
import { useScaffoldSession } from '../hooks/useScaffoldSession';
import { scaffoldSelection, scaffoldOutputToHtml } from '../scaffoldRun';
import { ScaffoldSlashComposer } from './ScaffoldSlashComposer';
import { AutoRunBlock } from './AutoRunBlock';
import { AutoEvaluation } from './AutoEvaluation';
import { autoModeAvailable, runAutoMode, type AutoAnswer, type AutoMode } from '../autoRun';
import { useUiStore } from '../store/useUiStore';
import { apiFetch, runAgentOperation } from '../services/api';
import { purgeSession, recordSessionTurns } from '../services/session';
import { logUserInput, logOutputRender, logScaffoldDecision, logFinalContent, downloadLogs } from '../services/logger';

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

// Chat history is stored per tab so each idea keeps its own conversation,
// matching the backend session memory (keyed by tab id). Switching tabs swaps
// the visible transcript instead of sharing one global thread.
const historyKey = (tabId: string | null | undefined) => `baselineChatHistory:${tabId || ''}`;

const ideaTitle = (m: ChatMessage) => (m.plainText || '').trim().split('\n')[0].slice(0, 120);

/** A final idea the user discarded: nothing later should build on it. */
const isDiscarded = (m: ChatMessage) => m.evaluation?.decision === 'discarded';

/** Each auto run keeps its papers under its own id in the knowledge graph. */
const autoRunIds = (history: ChatMessage[]) => history.filter(m => m.autoRun).map(m => m.id);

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
        if (autoLiveRef.current?.tabId === id) stopAuto();
        const runs = autoRunIds(id === activeTabId ? chatHistory : loadHistory(id));
        localStorage.removeItem(historyKey(id));
        closeTab(id);
        await Promise.all([id, ...runs].map(purgeSession));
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
    // The prior message the armed skill operates on (default: whole conversation).
    const [targetMessageId, setTargetMessageId] = useState<string | null>(null);

    // Auto mode: the run in progress (one at a time, like any other reply).
    const [autoAvailable] = useState(autoModeAvailable);
    const [autoArmed, setAutoArmed] = useState(false);
    const [autoMode, setAutoMode] = useState<AutoMode>('auto');
    // Guided: hands the user's answer to the run that is waiting for it.
    const autoAnswerRef = useRef<((answer: AutoAnswer) => void) | null>(null);
    const [autoLiveId, setAutoLiveId] = useState<string | null>(null);
    const autoLiveRef = useRef<{ tabId: string | null; controller: AbortController } | null>(null);
    const stopAuto = () => autoLiveRef.current?.controller.abort();
    // Nothing can receive the run's results once the chat is gone.
    useEffect(() => () => autoLiveRef.current?.controller.abort(), []);

    // The target references this tab's messages: reset it on a tab switch, swapped
    // during render like the transcript.
    const [targetTabId, setTargetTabId] = useState<string | null | undefined>(activeTabId);
    if (targetTabId !== activeTabId) {
        setTargetTabId(activeTabId);
        setTargetMessageId(null);
        setAutoArmed(false);
    }
    // Scaffold state and option generation, shared with the editor. The conversation
    // is the background; a "Use as target" message replaces it when suggestions are
    // generated, and is the focus when the scaffold runs.
    const session = useScaffoldSession({
        tabId: activeTabId,
        targetId: targetMessageId,
        getOptionContext: () => ({ ...targetContent({ recentDefault: true }), focus: '' }),
        getRunContext: () => {
            const target = targetMessageId ? chatHistory.find(m => m.id === targetMessageId) : null;
            return {
                ...targetContent({ recentDefault: true, ignoreTarget: true }),
                focus: target ? (target.plainText?.trim() || target.content || '').trim() : '',
            };
        },
    });
    const { armedSkill, configFor, patchConfig, skillOptions, skillTheories, selectSkill, clearSkill } = session;

    // The tour guide streams its own replies (not through isLoading), so the composer
    // also treats a guide reply in flight as busy.
    const [guideBusy, setGuideBusy] = useState(false);
    const busy = isLoading || guideBusy;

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

    // Header switch. Turning the skills off drops anything armed or targeted, since the
    // plain chat has no UI to see or clear it and it would otherwise steer the next
    // send. The typed draft and the transcript stay.
    const onScaffoldsToggled = (on: boolean) => {
        if (on) return;
        clearSkill();
        setAutoArmed(false);
        setTargetMessageId(null);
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
            if (autoLiveRef.current?.tabId === activeTabId) stopAuto();
            setChatHistory([]);
            localStorage.removeItem(historyKey(activeTabId));
            if (tourActive) endTour();
            // A scaffold armed against a message that no longer exists would
            // otherwise run on a dangling target.
            session.reset();
            setTargetMessageId(null);
            await Promise.all([activeTabId, ...autoRunIds(chatHistory)].map(purgeSession));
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
        // Scaffold results already carry rendered HTML with the editor's citation marks
        // (they open its References panel); plain replies are markdown.
        const html = msg.html
            ? msg.html
            : markdownToHtml(transformCitations(msg.content || '', sessionRefs));
        if (!html.trim()) return;

        const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId);
        // Drop the blank line the document ends on, so no gap is left above the text.
        updateTabContent(activeTabId, (tab?.content || '').replace(/(<p><\/p>)+$/, '') + html);

        // Carry over the message's references so the editor's References panel and
        // any [n] citations in the appended block resolve. Update BOTH the tab
        // references (persisted) AND activeReferences (what the floating panel
        // reads) — mirroring the pipeline path; relying on the DocumentEditor
        // sync effect alone left the panel empty after a chat "Add to editor".
        // A reply can also cite papers an earlier message introduced.
        const refs = mergeReferences(filterCitedReferences(html, sessionRefs), msg.refsStructured || []);
        if (refs.length) {
            const merged = mergeReferences(tab?.references, refs);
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
                .filter(m => !m.intro && !isDiscarded(m))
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
            .filter((m) => !m.intro && !isDiscarded(m))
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
        if (autoArmed && !skill) {
            runAuto();
        } else if (skill) {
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
        if (armedSkill) clearSkill();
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
        const body = session.buildRequest(key, { typed, knownRefs: sessionRefs });
        if (!body) return;

        // The user message renders in two parts: [scaffold] [selection]. `selection` is
        // what the user picked on the scaffold's options, or the text they typed into
        // its field. Decompose always shows the selected concepts.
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
        clearSkill();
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
            const { html, markdown, citedRefs } = scaffoldOutputToHtml(key, cfg, data.payload?.output, sessionRefs, payloadRefs);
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

    // Auto mode: run scaffolds back to back on the typed idea, the target message, or
    // the conversation so far. The run is one message of collapsible steps, followed by
    // the final idea as an ordinary reply that can be copied, targeted or edited.
    const runAuto = async () => {
        const tabId = activeTabId;
        const title = activeTab?.title || '';
        const typed = chatInput.trim();
        // The agent finds the idea itself, in the target message if there is one and
        // otherwise anywhere in the chat.
        const messages = chatHistory
            .filter(m => !m.intro && !isDiscarded(m) && (!targetMessageId || m.id === targetMessageId))
            .map(m => ({ role: m.role, text: (m.plainText?.trim() || m.content || '').trim(), refs: m.refsStructured || [] }))
            .filter(m => m.text);
        if (!typed && !messages.length) return;

        const setHist = historyWriter(tabId);
        replyTabRef.current = tabId;
        const mode = autoMode;
        const displayText = `${mode === 'guided' ? 'Guided' : 'Auto'}: ${typed || (targetMessageId ? 'develop the target message' : 'develop this idea')}`;
        const runId = uuidv4();
        setHist(prev => [...prev,
            { id: uuidv4(), role: 'user', content: displayText },
            { id: runId, role: 'assistant', content: '', autoRun: { status: 'running', mode, steps: [] } },
        ]);
        logUserInput(tabId, title, { query: displayText, scaffold: 'auto', scaffoldAction: { mode, targetMessageId } });
        setChatInput('');
        setAutoArmed(false);
        setTargetMessageId(null);
        const controller = new AbortController();
        autoLiveRef.current = { tabId, controller };
        setAutoLiveId(runId);
        setIsLoading(true);
        try {
            const { run, final } = await runAutoMode({
                mode,
                request: typed, messages, title: title === NEW_CHAT_TITLE ? '' : title, nodeId: runId, signal: controller.signal,
                call: async (body, onStatus, signal) => {
                    const data = await runAgentOperation(body, onStatus, signal);
                    if (data.graphDelta) useUiStore.getState().setGraphDelta(data.graphDelta);
                    return data;
                },
                onChange: (autoRun, refsStructured) =>
                    setHist(prev => prev.map(m => (m.id === runId ? { ...m, autoRun, refsStructured } : m))),
                choose: async (choice) => {
                    const answer = await new Promise<AutoAnswer>(resolve => { autoAnswerRef.current = resolve; });
                    autoAnswerRef.current = null;
                    logUserInput(tabId, title, { query: choice.question, scaffold: 'auto', scaffoldAction: { mode, choice, answer } });
                    return answer;
                },
                onBrief: (brief) =>
                    logOutputRender(tabId, title, { response: brief.idea, resultType: 'auto_brief', scaffold: 'auto', auto: { pick: brief.title, reason: brief.direction } }),
                onStep: ({ move, pick, reason, result }) =>
                    logOutputRender(tabId, title, { response: result, resultType: 'auto_step', scaffold: move, auto: { pick, reason } }),
            });
            if (!final) return;
            const finalId = uuidv4();
            setHist(prev => prev.some(m => m.id === runId) ? [...prev, {
                id: finalId, role: 'assistant', content: '', html: final.html, markdown: final.markdown, plainText: final.text, refsStructured: final.refs,
                evaluation: { runId, aiWeakOn: final.weakOn },
            }] : prev);
            logOutputRender(tabId, title, {
                response: final.text, resultType: 'auto_final', resultId: finalId,
                auto: { pick: '', reason: `${run.status}; ${final.weakOn ? (final.weakOn.length ? `weak on ${final.weakOn.join(', ')}` : 'met all criteria') : 'not critiqued'}` },
            });
            if (useEditorStore.getState().tabs.some(t => t.id === tabId)) {
                await recordSessionTurns(tabId, [{ role: 'user', content: displayText }, { role: 'assistant', content: final.text }]);
            }
        } finally {
            autoLiveRef.current = null;
            autoAnswerRef.current = null;
            setAutoLiveId(null);
            setIsLoading(false);
        }
    };

    // Keep or discard an auto run's final idea. A discarded idea folds away and is left
    // out of everything later turns build on.
    const decideIdea = (msg: ChatMessage, decision: 'kept' | 'discarded', ratings: Record<string, number>) => {
        if (!msg.evaluation) return;
        const evaluation = { ...msg.evaluation, decision, ratings };
        setChatHistory(prev => prev.map(m => (m.id === msg.id ? { ...m, evaluation } : m)));
        const text = msg.plainText || '';
        logScaffoldDecision(activeTabId, activeTab?.title, {
            scaffold: 'auto', resultId: msg.id, decision, response: text, ratings, aiWeakOn: evaluation.aiWeakOn,
        });
        if (decision === 'discarded' && targetMessageId === msg.id) setTargetMessageId(null);
        // The backend's memory already holds the idea, so tell it about the change.
        const name = ideaTitle(msg);
        if (decision === 'discarded') {
            recordSessionTurns(activeTabId, [{ role: 'user', content: `I discarded the idea "${name}". Don't build on it.` }]);
        } else if (isDiscarded(msg)) {
            recordSessionTurns(activeTabId, [{ role: 'user', content: `I'm keeping the idea "${name}" after all.` }]);
        }
    };

    // Decompose works on a passage the user highlights in the transcript: capture it
    // as the focus until its concepts have been generated.
    const captureGuideSelection = () => {
        if (armedSkill !== 'decompose' || skillOptions.decompose) return;
        const sel = window.getSelection()?.toString().trim();
        if (!sel || sel === ((configFor('decompose') as any).focus ?? '').trim()) return;
        patchConfig('decompose', { focus: sel });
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
        selectSkill(key);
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
                        <ScaffoldSwitch busy={busy} onToggle={onScaffoldsToggled} />
                        <HeaderMenu>
                            <HeaderMenuItem icon={<FileText size={14} />} onClick={() => navigate('/editor')} title="Switch to the editor interface">
                                Editor
                            </HeaderMenuItem>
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
                                        if (msg.autoRun) {
                                            return (
                                                <AutoRunBlock
                                                    key={msg.id}
                                                    run={msg.autoRun}
                                                    sessionRefs={sessionRefs}
                                                    live={autoLiveId === msg.id}
                                                    hideVerdict={chatHistory.some(m => m.evaluation?.runId === msg.id && !m.evaluation.decision)}
                                                    onStop={stopAuto}
                                                    onAnswer={(answer) => autoAnswerRef.current?.(answer)}
                                                    onInspect={() => { followRef.current = false; }}
                                                />
                                            );
                                        }
                                        const showTyping = (isLoading || guideBusy) && msg.role === 'assistant' && !msg.content.trim() && !msg.html && !msg.plainText;
                                        const item = (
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
                                                actions={messageActions}
                                            />
                                        );
                                        if (!msg.evaluation) return item;
                                        return (
                                            <Fragment key={msg.id}>
                                                {!isDiscarded(msg) && item}
                                                <AutoEvaluation
                                                    id={msg.id}
                                                    ideaTitle={ideaTitle(msg)}
                                                    evaluation={msg.evaluation}
                                                    onDecide={(decision, ratings) => decideIdea(msg, decision, ratings)}
                                                />
                                            </Fragment>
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
                                {!isBaseline ? (
                                    <ScaffoldSlashComposer
                                        armedSkill={armedSkill}
                                        chatInput={chatInput}
                                        onChatInput={setChatInput}
                                        busy={busy}
                                        noConversation={noConversation}
                                        configFor={configFor}
                                        skillOptions={skillOptions}
                                        skillTheories={skillTheories}
                                        onSelectSkill={selectSkill}
                                        onClearSkill={clearSkill}
                                        patchConfig={patchConfig}
                                        onGenerateOptions={session.generateOptions}
                                        onRegenerate={session.regenerate}
                                        onPickConcept={session.pickConcept}
                                        onDecomposeMore={session.decomposeMore}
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
                                        auto={autoAvailable ? { armed: autoArmed, setArmed: setAutoArmed, mode: autoMode, setMode: setAutoMode } : undefined}
                                    />
                                ) : (
                                <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-end', position: 'relative' }}>
                                    <textarea
                                        ref={textareaRef}
                                        value={chatInput}
                                        onChange={handleTextareaChange}
                                        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                                        placeholder="Type a message..."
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
                                        disabled={!chatInput.trim() || busy}
                                        style={{
                                            background: '#3b82f6',
                                            color: 'white',
                                            border: 'none',
                                            borderRadius: '8px',
                                            padding: '0 16px',
                                            cursor: (!chatInput.trim() || busy) ? 'not-allowed' : 'pointer',
                                            opacity: (!chatInput.trim() || busy) ? 0.6 : 1,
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
                                )}
                            </div>
                        </div>
                </>)}
            </div>{/* chat-main */}

        </div>
    );
}
