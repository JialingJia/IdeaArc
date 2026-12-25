import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, MutableRefObject } from 'react';
import { createPortal, flushSync } from 'react-dom';
import type { Editor } from '@tiptap/react';
import type { Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { Loader2, X } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { autoModeAvailable, type AutoAnswer, type AutoMode, type AutoRun } from '../autoRun';
import { startAutoRun } from '../autoRunSession';
import { AutoEvaluation, type IdeaEvaluation } from './AutoEvaluation';
import { ScaffoldSlashComposer, plainRequest } from './ScaffoldSlashComposer';
import { PassageSelectLayer, blockText } from './PassageSelectLayer';
import { useScaffoldSession } from '../hooks/useScaffoldSession';
import { scaffoldOutputToHtml, scaffoldSelection } from '../scaffoldRun';
import { runWritingRequest } from '../writingRequest';
import { apiFetch, runAgentOperation } from '../services/api';
import { logOutputRender, logScaffoldDecision, logUserInput } from '../services/logger';
import { skillByKey } from '../skills';
import { useAutoRuns } from '../store/useAutoRuns';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import { replaceAutoRunHtml, type AutoRunAction, type RunMode } from '../tiptap/AutoRunNode';
import { slashScaffoldKey, type SlashScaffoldState } from '../tiptap/SlashScaffoldExtension';
import { readAutoResult, scaffoldResultHtml, type ResultDecision } from '../tiptap/ScaffoldResultNode';
import type { FunctionType, RefEntry, SynthSource } from '../types';
import { filterCitedReferences, mergeReferences, visibleText } from '../utils';

export interface EditorScaffoldHandlers {
    onSlash: (pos: number) => boolean;
    onDecide: (resultId: string, decision: ResultDecision, ratings?: Record<string, number>) => void;
    onAutoRun: (runId: string, action: AutoRunAction) => void;
}

interface Props {
    editor: Editor;
    tabId: string;
    /** Filled in here; the editor's extensions call through it. */
    handlersRef: MutableRefObject<EditorScaffoldHandlers | null>;
    onBusyChange: (busy: boolean) => void;
    /** Called after this layer changes the document, so the change isn't mistaken for
        the participant's own typing. */
    onDocumentWritten: (html: string | ((before: string) => string)) => void;
}

// Blocks that aren't the participant's text: runs, undecided results, and originals an
// earlier version of the editor collapsed.
const isOwnText = (node: PMNode) => !['scaffoldResult', 'autoRun'].includes(node.type.name) && !node.attrs?.superseded;

/** What controls a run in progress (auto mode or a writing request); what it shows is in useAutoRuns. */
interface LiveAuto {
    controller: AbortController;
    tabId: string;
    answer: ((answer: AutoAnswer) => void) | null;
    /** Its block was deleted, so nothing should be written. */
    dropped?: boolean;
}

/**
 * The scaffolding skills in the editor: "/" on an empty line opens the composer
 * there, and the result comes back as a block to keep or discard. The composer and
 * the scaffold logic are the ones the chat uses.
 */
export function EditorScaffoldLayer({ editor, tabId, handlersRef, onBusyChange, onDocumentWritten }: Props) {
    const scaffoldsEnabled = useUiStore(s => s.scaffoldsEnabled);
    const [container] = useState(() => {
        const el = document.createElement('div');
        el.className = 'editor-slash';
        return el;
    });
    const [open, setOpen] = useState(false);
    const [input, setInput] = useState('/');
    // The passage the scaffold works on; null = the whole document.
    const [target, setTarget] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState('');
    const [error, setError] = useState('');
    // Auto mode: any number of runs, each a block of its own in the document.
    const [autoAvailable] = useState(autoModeAvailable);
    const [autoArmed, setAutoArmed] = useState(false);
    const [autoMode, setAutoMode] = useState<AutoMode>('auto');
    // A plain writing request; it runs as a block of its own too.
    const [askArmed, setAskArmed] = useState(false);
    const autoRuns = useRef(new Map<string, LiveAuto>());
    const autoRunning = useAutoRuns(s => Object.values(s.runs).some(r => r.live && r.tabId === tabId));
    // The tab whose document the editor holds; behind `tabId` for a moment on a switch.
    const loadedTabRef = useRef(tabId);
    // The user's and the AI's view of the idea just decided on; the block itself is gone by then.
    const [verdict, setVerdict] = useState<(Omit<IdeaEvaluation, 'runId'> & { id: string; title: string }) | null>(null);
    // Whether the user highlighted the target, rather than it being the paragraph above.
    const highlightedRef = useRef(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // The run whose result the open composer is waiting for.
    const runRef = useRef(0);
    const cancelledRef = useRef(new Set<number>());

    useEffect(() => { onBusyChange(busy || autoRunning); }, [busy, autoRunning, onBusyChange]);

    const getTab = (id = tabId) => useEditorStore.getState().tabs.find(t => t.id === id);

    const documentText = () => {
        const parts: string[] = [];
        editor.state.doc.forEach(node => { if (isOwnText(node)) parts.push(blockText(node)); });
        return parts.filter(Boolean).join('\n\n');
    };
    /** The document as auto mode reads it: a full version the user kept from an earlier
        run stands on its own, so the latest one can be told apart from what it grew from. */
    const documentParts = () => {
        const nodes: PMNode[] = [];
        editor.state.doc.forEach(node => { if (isOwnText(node) && blockText(node)) nodes.push(node); });
        const parts: { role: 'user' | 'assistant'; text: string }[] = [];
        for (let i = 0; i < nodes.length;) {
            const isKept = (n: PMNode) => n.attrs.scaffoldType === 'auto' && !!n.attrs.scaffoldId;
            let end = i + 1;
            if (isKept(nodes[i])) nodes.forEach((n, k) => { if (n.attrs.scaffoldId === nodes[i].attrs.scaffoldId) end = Math.max(end, k + 1); });
            else while (end < nodes.length && !isKept(nodes[end])) end++;
            parts.push({ role: isKept(nodes[i]) ? 'assistant' : 'user', text: nodes.slice(i, end).map(blockText).join('\n\n') });
            i = end;
        }
        return parts;
    };
    /** The document around a position, for text to be written there. */
    const documentAround = (pos: number) => {
        const parts: { before: string[]; after: string[] } = { before: [], after: [] };
        editor.state.doc.forEach((node, offset) => {
            const text = isOwnText(node) && offset !== pos ? blockText(node) : '';
            if (text) parts[offset < pos ? 'before' : 'after'].push(node.type.name === 'heading' ? `${'#'.repeat(node.attrs.level)} ${text}` : text);
        });
        return { before: parts.before.join('\n\n'), after: parts.after.join('\n\n') };
    };
    // Synthesize combines the passages the user selects, so it has no single target.
    const context = () => ({
        title: getTab()?.title || '',
        description: documentText(),
        focus: session.armedSkill === 'synthesize' ? '' : target ?? '',
    });
    const session = useScaffoldSession({ tabId, targetId: target, getOptionContext: context, getRunContext: context });
    const { armedSkill, configFor, patchConfig } = session;
    const sources: SynthSource[] = (configFor('synthesize') as any).sourceItems || [];

    const setPlugin = (value: SlashScaffoldState | null) => {
        // Clearing an already clear state would re-enter through the listener below.
        if (editor.isDestroyed || (!value && !slashScaffoldKey.getState(editor.state))) return;
        editor.view.dispatch(editor.state.tr.setMeta(slashScaffoldKey, value).setMeta('addToHistory', false));
    };

    // ----- Open / close --------------------------------------------------------
    const passageAbove = (pos: number) => {
        let above: { from: number; to: number; text: string } | null = null;
        editor.state.doc.forEach((node, offset) => {
            if (offset >= pos || !isOwnText(node) || node.type.name === 'heading') return;
            const text = blockText(node);
            if (text) above = { from: offset + 1, to: offset + node.nodeSize - 1, text };
        });
        return above as { from: number; to: number; text: string } | null;
    };
    const openAt = (pos: number): boolean => {
        if (!scaffoldsEnabled || busy) return false;
        // Point the scaffold at the paragraph above the line, if there is one.
        const passage = passageAbove(pos);
        session.reset();
        setInput('/');
        setError('');
        setVerdict(null);
        highlightedRef.current = false;
        setTarget(passage?.text ?? null);
        setPlugin({ pos, container, target: passage && { from: passage.from, to: passage.to } });
        setOpen(true);
        return true;
    };

    const close = () => {
        setOpen(false);
        setBusy(false);
        setStatus('');
        setError('');
        setAutoArmed(false);
        setAskArmed(false);
        session.reset();
        setPlugin(null);
    };

    /** Leave without running: back to the empty line, with any text typed there. */
    const exit = (text: string) => {
        const pos = slashScaffoldKey.getState(editor.state)?.pos;
        close();
        if (pos === undefined) { editor.commands.focus(); return; }
        const chain = editor.chain().focus(pos + 1);
        if (text) chain.insertContent({ type: 'text', text });
        chain.run();
    };

    const cancelRun = () => {
        cancelledRef.current.add(runRef.current);
        setBusy(false);
        setStatus('');
    };

    // Another tab was opened, or the skills were switched off. A run in progress is
    // not cancelled by a tab switch: its result still goes to the tab it came from.
    const openTabRef = useRef(tabId);
    useEffect(() => {
        if (openTabRef.current === tabId && scaffoldsEnabled) return;
        openTabRef.current = tabId;
        setVerdict(null);
        if (open) close();
        // The editor loads this tab's document right after this effect.
        queueMicrotask(() => { loadedTabRef.current = tabRef.current; });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tabId, scaffoldsEnabled]);

    // The line the composer replaced is gone (cleared session, document replaced).
    useEffect(() => {
        if (!open) return;
        const onTransaction = () => { if (!slashScaffoldKey.getState(editor.state)) close(); };
        editor.on('transaction', onTransaction);
        return () => { editor.off('transaction', onTransaction); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, editor]);

    useEffect(() => {
        if (!open) return;
        container.scrollIntoView({ block: 'nearest' });
        const el = textareaRef.current;
        el?.focus({ preventScroll: true });
        el?.setSelectionRange(el.value.length, el.value.length);
    }, [open, container]);
    // Keep the composer in view as its menus open, unless the user has scrolled away
    // from it (to read, or to find a passage).
    useEffect(() => {
        if (!open) return;
        const observer = new ResizeObserver(() => {
            const { top, bottom } = container.getBoundingClientRect();
            if (top < window.innerHeight && bottom > 0) container.scrollIntoView({ block: 'nearest' });
        });
        observer.observe(container);
        return () => observer.disconnect();
    }, [open, container]);

    // ----- Target --------------------------------------------------------------
    const retarget = (text: string | null, range: { from: number; to: number } | null) => {
        setTarget(text);
        const plugin = slashScaffoldKey.getState(editor.state);
        if (plugin) setPlugin({ ...plugin, target: range });
        if (armedSkill === 'decompose') session.setDecomposeFocus(text ?? '');
    };
    // While the composer is open, highlighting a passage points the scaffold at it.
    const onHighlightRef = useRef<() => void>(() => {});
    onHighlightRef.current = () => {
        if (busy || armedSkill === 'synthesize') return;
        const { from, to, empty } = editor.state.selection;
        const text = empty ? '' : editor.state.doc.textBetween(from, to, '\n').trim();
        if (!text || text === target) return;
        highlightedRef.current = true;
        retarget(text, { from, to });
        textareaRef.current?.focus({ preventScroll: true });
        container.scrollIntoView({ block: 'nearest' });
    };
    useEffect(() => {
        if (!open) return;
        // On mouseup, not on every selection change, so a drag counts once. The
        // timeout lets ProseMirror read the final selection first.
        const onMouseUp = (e: MouseEvent) => {
            if (container.contains(e.target as Node) || !editor.view.dom.contains(e.target as Node)) return;
            setTimeout(() => onHighlightRef.current(), 0);
        };
        document.addEventListener('mouseup', onMouseUp);
        return () => document.removeEventListener('mouseup', onMouseUp);
    }, [open, container, editor]);

    const selectSkill = (key: FunctionType) => {
        setError('');
        session.selectSkill(key);
        if (key === 'decompose' && target) session.setDecomposeFocus(target);
    };

    // ----- Run -----------------------------------------------------------------
    const saveReferences = (id: string, refs: RefEntry[]) => {
        useEditorStore.getState().updateTabReferences(id, refs);
        if (useEditorStore.getState().activeTabId === id) useUiStore.getState().setActiveReferences(refs);
    };

    /** Put a result where the composer was, or at the end of its document if the
        user has moved on since. */
    const placeResult = (html: string, stillWaiting: boolean) => {
        const store = useEditorStore.getState();
        if (editor.isDestroyed || store.activeTabId !== tabId) {
            store.updateTabContent(tabId, (getTab()?.content || '') + html);
            return;
        }
        const pos = stillWaiting ? slashScaffoldKey.getState(editor.state)?.pos : undefined;
        const line = pos === undefined ? null : editor.state.doc.nodeAt(pos);
        if (stillWaiting) close();
        const end = editor.state.doc.content.size;
        editor.commands.insertContentAt(line ? { from: pos!, to: pos! + line.nodeSize } : end, html);
        const after = editor.getHTML();
        store.updateTabContent(tabId, after);
        onDocumentWritten(after);
    };

    // ----- Auto runs -------------------------------------------------------------
    /** Where a run's block is in the open document, or null. */
    const findRun = (runId: string): number | null => {
        let found: number | null = null;
        editor.state.doc.descendants((node, pos) => {
            if (node.type.name === 'autoRun' && node.attrs.runId === runId) found = pos;
            return found === null;
        });
        return found;
    };
    const isLoaded = (id: string) => !editor.isDestroyed && loadedTabRef.current === id && useEditorStore.getState().activeTabId === id;

    /** Make a change above the writer's cursor without moving the line they are writing. */
    const holdCaret = (change: () => void) => {
        const canvas = editor.isDestroyed ? null : editor.view.dom.closest('.editor-canvas');
        const caretTop = () => editor.view.coordsAtPos(editor.state.selection.head).top;
        const before = canvas && editor.view.hasFocus() ? caretTop() : null;
        flushSync(change); // on screen at once, so the shift can be measured and undone in the same frame
        if (!canvas || before === null || before < canvas.getBoundingClientRect().top || before > window.innerHeight) return;
        canvas.scrollTop += caretTop() - before;
    };

    /** Replace a run's block with its final idea, wherever the writer is by now. */
    const placeIdea = (runId: string, html: string) => {
        const store = useEditorStore.getState();
        const pos = isLoaded(tabId) ? findRun(runId) : null;
        if (pos === null) {
            const content = replaceAutoRunHtml(getTab()?.content || '', runId, html);
            if (content !== null) store.updateTabContent(tabId, content);
            return;
        }
        const writing = editor.isFocused;
        // Not an undo step: undo should take back the writer's own last edit.
        holdCaret(() => editor.chain().setMeta('addToHistory', false)
            .insertContentAt({ from: pos, to: pos + 1 }, html, { updateSelection: false }).run());
        const after = editor.getHTML();
        store.updateTabContent(tabId, after);
        // Text being written right now still counts as the writer's edit.
        onDocumentWritten(writing ? before => replaceAutoRunHtml(before, runId, html) ?? before : after);
    };

    /** End a run whose block or document is gone, without writing anything. */
    const dropRun = (runId: string) => {
        const live = autoRuns.current.get(runId);
        if (!live) return;
        live.dropped = true;
        autoRuns.current.delete(runId);
        live.controller.abort();
    };
    useEffect(() => {
        const onUpdate = () => {
            if (!isLoaded(tabRef.current)) return;
            [...autoRuns.current].forEach(([runId, live]) => {
                if (live.tabId === tabRef.current && findRun(runId) === null) dropRun(runId);
            });
        };
        editor.on('transaction', onUpdate);
        const unsubscribe = useEditorStore.subscribe(({ tabs }) => {
            [...autoRuns.current].forEach(([runId, live]) => { if (!tabs.some(t => t.id === live.tabId)) dropRun(runId); });
        });
        const runs = autoRuns.current;
        return () => {
            editor.off('transaction', onUpdate);
            unsubscribe();
            // Leaving the editor ends the runs; what they have written so far is still saved.
            runs.forEach(live => live.controller.abort());
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editor]);

    // Auto mode and writing requests read the whole document, unless the user pointed at a
    // passage. The single scaffolds work on the paragraph above.
    const readsDocument = open && !armedSkill && (autoArmed || askArmed || !!plainRequest(input, autoAvailable));
    const readDocumentRef = useRef(false);
    useEffect(() => {
        const changed = readsDocument !== readDocumentRef.current;
        readDocumentRef.current = readsDocument;
        if (!open || !changed || highlightedRef.current) return;
        const pos = slashScaffoldKey.getState(editor.state)?.pos;
        const passage = readsDocument || pos === undefined ? null : passageAbove(pos);
        retarget(passage?.text ?? null, passage);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, readsDocument]);

    // A run collects its papers under its own id, so runs on different ideas don't share
    // them. The link lets clearing the document remove them too.
    const linkRun = (runId: string) => {
        apiFetch('/api/graph/link-batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sourceId: runId, targetIds: [tabId], edgeType: 'spawned_from' }),
        }).catch(err => console.error('Failed to link the run to its document:', err));
    };
    /** Add a result's papers to the document's references; returns the ids that are new. */
    const addReferences = (refs: RefEntry[]) => {
        const before = getTab()?.references || [];
        const known = new Set(before.map(r => r.paperId));
        const added = refs.map(r => r.paperId).filter(id => !known.has(id));
        if (added.length) saveReferences(tabId, mergeReferences(before, refs));
        return added;
    };

    // `messages` is a copy of the document as it is now: what is written while the agent
    // works never reaches it.
    const startRun = async (runId: string, mode: AutoMode, typed: string, passage: string, messages: { role: 'user' | 'assistant'; text: string }[]) => {
        const { setRun } = useAutoRuns.getState();
        const refs = getTab()?.references || [];
        const title = getTab()?.title || '';
        const live: LiveAuto = { controller: new AbortController(), tabId, answer: null };
        autoRuns.current.set(runId, live);
        logUserInput(tabId, title, {
            query: `${mode === 'guided' ? 'Guided' : 'Auto'}: ${typed || 'develop this idea'}`,
            annotation: passage, scaffold: 'auto', scaffoldAction: { mode },
        });
        let view: { run: AutoRun; refs: RefEntry[] } = { run: { status: 'running', mode, steps: [] }, refs };
        const show = (isLive: boolean) => holdCaret(() => setRun(runId, { tabId, ...view, live: isLive }));
        show(true);
        linkRun(runId);
        const resultId = uuidv4();
        const { run: finished, final } = await startAutoRun({
            mode, request: typed, messages: messages.map(m => ({ ...m, refs })), title, nodeId: runId, signal: live.controller.signal,
            tabId, tabTitle: title, finalId: resultId,
            onChange: (next, nextRefs) => {
                view = { run: next, refs: nextRefs };
                if (!live.dropped) show(true);
            },
            waitForAnswer: () => new Promise<AutoAnswer>(resolve => { live.answer = resolve; }),
        });
        view.run = finished;
        if (autoRuns.current.get(runId) === live) autoRuns.current.delete(runId);
        if (live.dropped || !final) {
            // The block (or, if it was deleted, an undo of that) offers to run it again.
            if (getTab()) show(false);
            else setRun(runId, null);
            return;
        }
        const addedRefs = addReferences(final.refs);
        placeIdea(runId, scaffoldResultHtml({
            resultId, functionType: 'auto', summary: '', addedRefs,
            auto: { ...view, aiWeakOn: final.weakOn },
        }, final.html));
        setRun(runId, null);
    };
    /** Write what the user asked for. Like an auto run, it only knows the document as it is now. */
    const startRequest = async (runId: string, request: string, passage: string, pos: number) => {
        const { setRun } = useAutoRuns.getState();
        const around = documentAround(pos);
        const refs = getTab()?.references || [];
        const title = getTab()?.title || '';
        const live: LiveAuto = { controller: new AbortController(), tabId, answer: null };
        autoRuns.current.set(runId, live);
        logUserInput(tabId, title, { query: request, annotation: passage, scaffold: 'ask' });
        const show = (status: AutoRun['status'], activity = '') =>
            holdCaret(() => setRun(runId, { tabId, refs, run: { mode: 'auto', status, activity, steps: [] }, live: status === 'running' }));
        show('running', 'Writing…');
        linkRun(runId);
        try {
            const { html, citedRefs } = await runWritingRequest({
                request, passage, ...around, refs, nodeId: runId, signal: live.controller.signal,
                onStatus: text => { if (!live.dropped && !live.controller.signal.aborted) show('running', text); },
            });
            live.controller.signal.throwIfAborted();
            const resultId = uuidv4();
            logOutputRender(tabId, title, { response: visibleText(html), resultType: 'plain', scaffold: 'ask', resultId });
            autoRuns.current.delete(runId);
            const addedRefs = addReferences(citedRefs);
            placeIdea(runId, scaffoldResultHtml({ resultId, functionType: 'ask', summary: request, addedRefs }, html));
            setRun(runId, null);
        } catch (err) {
            const stopped = live.controller.signal.aborted;
            if (!stopped) console.error('Writing request failed:', err);
            if (autoRuns.current.get(runId) === live) autoRuns.current.delete(runId);
            if (getTab()) show(stopped ? 'stopped' : 'failed');
            else setRun(runId, null);
        }
    };
    const contextOf = (passage: string) => (passage ? [{ role: 'user' as const, text: passage }] : documentParts());

    /** Put a run where the composer is, and the cursor below it, ready to write on. */
    const runAsBlock = (mode: RunMode, typed: string) => {
        const pos = slashScaffoldKey.getState(editor.state)?.pos;
        const line = pos === undefined ? null : editor.state.doc.nodeAt(pos);
        const passage = (highlightedRef.current && target) || '';
        const messages = contextOf(passage);
        if (pos === undefined || !line || (!typed && (mode === 'ask' || !messages.length))) return;
        const runId = uuidv4();
        close();
        const { schema, tr } = editor.state;
        tr.replaceWith(pos, pos + line.nodeSize, schema.nodes.autoRun.create({ runId, mode, request: typed, target: passage }));
        const next = tr.doc.nodeAt(pos + 1);
        if (!next) tr.insert(pos + 1, schema.nodes.paragraph.create());
        const canWrite = !next || (next.type.name === 'paragraph' && !next.content.size);
        if (canWrite) tr.setSelection(TextSelection.create(tr.doc, pos + 2));
        editor.view.dispatch(tr.setMeta('addToHistory', false));
        const html = editor.getHTML();
        useEditorStore.getState().updateTabContent(tabId, html);
        onDocumentWritten(html);
        if (mode === 'ask') startRequest(runId, typed, passage, pos);
        else startRun(runId, mode, typed, passage, messages);
        if (canWrite) editor.view.focus();
    };

    const onAutoRun = (runId: string, action: AutoRunAction) => {
        const live = autoRuns.current.get(runId);
        if (action === 'stop') { live?.controller.abort(); return; }
        if (typeof action === 'object') {
            live?.answer?.(action.answer);
            if (live) live.answer = null;
            return;
        }
        const pos = findRun(runId);
        if (pos === null || live) return;
        if (action === 'retry') {
            const { mode, request, target: passage } = editor.state.doc.nodeAt(pos)!.attrs;
            if (mode === 'ask') { startRequest(runId, request, passage, pos); return; }
            const messages = contextOf(passage);
            if (request || messages.length) startRun(runId, mode, request, passage, messages);
            return;
        }
        // Back to an empty line.
        const { schema, tr } = editor.state;
        tr.replaceWith(pos, pos + 1, schema.nodes.paragraph.create());
        editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)));
        editor.view.focus();
        useEditorStore.getState().updateTabContent(tabId, editor.getHTML());
    };

    const run = async () => {
        if (autoArmed && !armedSkill) { runAsBlock(autoMode, input.trim()); return; }
        const key = armedSkill;
        if (!key || busy) return;
        const skill = skillByKey[key];
        const cfg = configFor(key) as any;
        const knownRefs = getTab()?.references || [];
        const body = session.buildRequest(key, { knownRefs });
        if (!body) return;
        const title = getTab()?.title || '';
        const summary = scaffoldSelection(key, cfg, session.skillOptions.frame || []);
        const runId = ++runRef.current;
        logUserInput(tabId, title, {
            query: summary || skill.label,
            annotation: context().focus,
            scaffold: key,
            scaffoldAction: cfg,
        });
        setBusy(true);
        setError('');
        setStatus(`Using ${skill.label}…`);
        const cancelled = () => cancelledRef.current.has(runId);
        // Still the run this composer is waiting on (not cancelled, same tab)?
        const waiting = () => !cancelled() && runRef.current === runId && busyRef.current && tabRef.current === tabId;
        try {
            const data = await runAgentOperation(body, text => { if (waiting()) setStatus(`${skill.label}: ${text}`); });
            if (cancelled()) return;
            if (data.graphDelta) useUiStore.getState().setGraphDelta(data.graphDelta);
            const payloadRefs: RefEntry[] = data.payload?.refsStructured || [];
            const { html, citedRefs } = scaffoldOutputToHtml(key, cfg, data.payload?.output, knownRefs, payloadRefs);
            const plain = visibleText(html);
            if (data.payload?.output == null || !plain) throw new Error('The scaffold returned nothing');
            if (!getTab()) return; // the document was closed meanwhile

            const addedRefs = addReferences(citedRefs.length ? citedRefs : payloadRefs);

            const resultId = uuidv4();
            logOutputRender(tabId, title, { response: plain, resultType: 'scaffolded', scaffold: key, resultId });
            placeResult(scaffoldResultHtml({ resultId, functionType: key, summary, addedRefs }, html), waiting());
        } catch (err) {
            console.error('Scaffold failed:', err);
            // Everything the user set up is still there, so they can just run it again.
            if (waiting()) {
                setBusy(false);
                setStatus('');
                setError(`${skill.label} didn’t finish. Run it again to retry.`);
            }
        }
    };
    const busyRef = useRef(busy);
    busyRef.current = busy;
    const tabRef = useRef(tabId);
    tabRef.current = tabId;

    // ----- Keep / Discard --------------------------------------------------------
    // References removed by a Discard, put back if it is undone and the result is kept.
    const discardedRefs = useRef(new Map<string, RefEntry[]>());
    const decide = (resultId: string, decision: ResultDecision, ratings?: Record<string, number>) => {
        let found: { pos: number; node: PMNode } | null = null;
        editor.state.doc.descendants((node, pos) => {
            if (node.type.name === 'scaffoldResult' && node.attrs.resultId === resultId) found = { pos, node };
            return !found;
        });
        if (!found) return;
        const { pos, node } = found as { pos: number; node: PMNode };
        const scaffold = node.attrs.functionType as FunctionType | 'auto' | 'ask';
        const tab = getTab();
        const stateBefore = editor.getHTML();
        const auto = scaffold === 'auto' ? { ratings: ratings ?? {}, aiWeakOn: readAutoResult(node.attrs)?.aiWeakOn ?? null } : null;
        logScaffoldDecision(tabId, tab?.title, { scaffold, resultId, decision, response: blockText(node), ...auto });
        if (auto) setVerdict({ id: resultId, title: node.firstChild?.textContent || '', decision, ...auto });

        const tr = editor.state.tr;
        if (decision === 'kept') {
            // Unwrap into regular text; the paragraphs remember which scaffold wrote them.
            tr.replaceWith(pos, pos + node.nodeSize, node.content);
            if (scaffold !== 'ask') tr.doc.nodesBetween(pos, pos + node.content.size, (child, childPos) => {
                if (childPos >= pos && ['paragraph', 'heading'].includes(child.type.name)) {
                    tr.setNodeMarkup(childPos, undefined, { ...child.attrs, scaffoldType: scaffold, scaffoldId: resultId });
                }
            });
        } else {
            const isEmptyLine = (n: PMNode | null) => n?.type.name === 'paragraph' && !n.content.size;
            const $pos = tr.doc.resolve(pos);
            tr.delete(pos, pos + node.nodeSize);
            // A discarded request leaves the empty line it was typed on, unless there is one already.
            if (scaffold === 'ask' && !isEmptyLine($pos.nodeBefore) && !isEmptyLine(tr.doc.nodeAt(pos))) {
                tr.insert(pos, editor.state.schema.nodes.paragraph.create());
            }
        }
        editor.view.dispatch(tr);

        const stateAfter = editor.getHTML();
        const store = useEditorStore.getState();
        store.updateTabContent(tabId, stateAfter);
        onDocumentWritten(stateAfter);
        if (decision === 'kept') {
            const dropped = discardedRefs.current.get(resultId);
            if (dropped) saveReferences(tabId, mergeReferences(tab?.references, dropped));
            store.addTrajectoryEvent({
                id: uuidv4(), timestamp: Date.now(), scaffoldType: `kept:${scaffold}`, level: 'idea',
                stateBefore, stateAfter, parentId: tab?.historyCursor ?? null, tabId,
            });
            return;
        }
        // Drop the papers only this result brought in.
        let added: string[] = [];
        try { added = JSON.parse(node.attrs.addedRefs || '[]'); } catch { /* keep them */ }
        if (!added.length) return;
        const refs = tab?.references || [];
        const stillCited = new Set(filterCitedReferences(stateAfter, refs).map(r => r.paperId));
        const isDropped = (r: RefEntry) => added.includes(r.paperId) && !stillCited.has(r.paperId);
        discardedRefs.current.set(resultId, refs.filter(isDropped));
        saveReferences(tabId, refs.filter(r => !isDropped(r)));
    };

    handlersRef.current = { onSlash: openAt, onDecide: decide, onAutoRun };

    const card = verdict && (
        <div className="editor-card" role="status">
            <button type="button" className="editor-card-close" onClick={() => setVerdict(null)} aria-label="Close"><X size={14} /></button>
            <AutoEvaluation id={verdict.id} ideaTitle={verdict.title} aiWeakOn={verdict.aiWeakOn} decision={verdict.decision} ratings={verdict.ratings} />
        </div>
    );
    if (!open) return card;
    const toggleSource = (source: SynthSource) => patchConfig('synthesize', {
        sourceItems: sources.some(s => s.id === source.id) ? sources.filter(s => s.id !== source.id) : [...sources, source],
    });

    return (
        <>
            {armedSkill === 'synthesize' && !busy && <PassageSelectLayer editor={editor} items={sources} onToggle={toggleSource} />}
            {createPortal(
                // Clicking a menu row keeps the cursor in the text box, so Enter still runs.
                <div
                    className={`editor-slash-inner${armedSkill || autoArmed || askArmed ? ' is-armed' : ''}${autoArmed || askArmed ? ' is-auto' : ''}${armedSkill === 'synthesize' ? ' picks-sources' : ''}${busy ? ' is-busy' : ''}`}
                    style={armedSkill ? { '--accent': skillByKey[armedSkill].color } as CSSProperties : undefined}
                    onMouseDown={e => { if (!(e.target as HTMLElement).closest('input, textarea, a')) e.preventDefault(); }}
                >
                    <ScaffoldSlashComposer
                        auto={autoAvailable ? { armed: autoArmed, setArmed: on => { setAutoArmed(on); setError(''); }, mode: autoMode, setMode: setAutoMode } : undefined}
                        ask={{ armed: askArmed, setArmed: setAskArmed, send: request => runAsBlock('ask', request) }}
                        surface="editor"
                        onExit={exit}
                        armedSkill={armedSkill}
                        chatInput={input}
                        onChatInput={setInput}
                        busy={busy}
                        noConversation={autoArmed && !documentText()}
                        configFor={configFor}
                        skillOptions={session.skillOptions}
                        skillTheories={session.skillTheories}
                        onSelectSkill={selectSkill}
                        onClearSkill={session.clearSkill}
                        patchConfig={patchConfig}
                        onGenerateOptions={session.generateOptions}
                        onRegenerate={session.regenerate}
                        onPickConcept={session.pickConcept}
                        onDecomposeMore={session.decomposeMore}
                        targetSnippet={armedSkill === 'synthesize' ? null : target}
                        targetId={target}
                        onClearTarget={() => retarget(null, null)}
                        onSend={run}
                        textareaRef={textareaRef}
                    />
                    {busy && (
                        <div className="editor-slash-status">
                            <Loader2 size={13} className="spin" /> <span>{status}</span>
                            <button type="button" onClick={cancelRun}><X size={12} /> Cancel</button>
                        </div>
                    )}
                    {error && <div className="editor-slash-error" role="alert">{error}</div>}
                </div>,
                container,
            )}
        </>
    );
}
