import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/react';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Loader2, X } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { ScaffoldSlashComposer } from './ScaffoldSlashComposer';
import { PassageSelectLayer, blockText } from './PassageSelectLayer';
import { useScaffoldSession } from '../hooks/useScaffoldSession';
import { scaffoldOutputToHtml, scaffoldSelection } from '../scaffoldRun';
import { runAgentOperation } from '../services/api';
import { logOutputRender, logScaffoldDecision, logUserInput } from '../services/logger';
import { skillByKey } from '../skills';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import { slashScaffoldKey, type SlashScaffoldState } from '../tiptap/SlashScaffoldExtension';
import { scaffoldResultHtml, type ResultDecision } from '../tiptap/ScaffoldResultNode';
import type { FunctionType, RefEntry, SynthSource } from '../types';
import { filterCitedReferences, mergeReferences, visibleText } from '../utils';

export interface EditorScaffoldHandlers {
    onSlash: (pos: number) => boolean;
    onDecide: (resultId: string, decision: ResultDecision) => void;
}

interface Props {
    editor: Editor;
    tabId: string;
    /** Filled in here; the editor's extensions call through it. */
    handlersRef: MutableRefObject<EditorScaffoldHandlers | null>;
    onBusyChange: (busy: boolean) => void;
    /** Called after this layer changes the document, so the change isn't mistaken for
        the participant's own typing. */
    onDocumentWritten: (html: string) => void;
}

// Blocks that aren't the participant's text: undecided results, and originals an
// earlier version of the editor collapsed.
const isOwnText = (node: PMNode) => node.type.name !== 'scaffoldResult' && !node.attrs?.superseded;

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
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // The run whose result the open composer is waiting for.
    const runRef = useRef(0);
    const cancelledRef = useRef(new Set<number>());

    useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

    const getTab = (id = tabId) => useEditorStore.getState().tabs.find(t => t.id === id);

    const documentText = () => {
        const parts: string[] = [];
        editor.state.doc.forEach(node => { if (isOwnText(node)) parts.push(blockText(node)); });
        return parts.filter(Boolean).join('\n\n');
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
    const openAt = (pos: number): boolean => {
        if (!scaffoldsEnabled || busy) return false;
        // Point the scaffold at the paragraph above the line, if there is one.
        let above: { from: number; to: number; text: string } | null = null;
        editor.state.doc.forEach((node, offset) => {
            if (offset >= pos || !isOwnText(node) || node.type.name === 'heading') return;
            const text = blockText(node);
            if (text) above = { from: offset + 1, to: offset + node.nodeSize - 1, text };
        });
        const passage = above as { from: number; to: number; text: string } | null;
        session.reset();
        setInput('/');
        setError('');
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
        if (open) close();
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

    const run = async () => {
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

            const before = getTab()?.references || [];
            const refs = citedRefs.length ? citedRefs : payloadRefs;
            const known = new Set(before.map(r => r.paperId));
            const addedRefs = refs.map(r => r.paperId).filter(id => !known.has(id));
            if (addedRefs.length) saveReferences(tabId, mergeReferences(before, refs));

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
    const decide = (resultId: string, decision: ResultDecision) => {
        let found: { pos: number; node: PMNode } | null = null;
        editor.state.doc.descendants((node, pos) => {
            if (node.type.name === 'scaffoldResult' && node.attrs.resultId === resultId) found = { pos, node };
            return !found;
        });
        if (!found) return;
        const { pos, node } = found as { pos: number; node: PMNode };
        const scaffold = node.attrs.functionType as FunctionType;
        const tab = getTab();
        const stateBefore = editor.getHTML();
        logScaffoldDecision(tabId, tab?.title, { scaffold, resultId, decision, response: blockText(node) });

        const tr = editor.state.tr;
        if (decision === 'kept') {
            // Unwrap into regular text; the paragraphs remember which scaffold wrote them.
            tr.replaceWith(pos, pos + node.nodeSize, node.content);
            tr.doc.nodesBetween(pos, pos + node.content.size, (child, childPos) => {
                if (childPos >= pos && ['paragraph', 'heading'].includes(child.type.name)) {
                    tr.setNodeMarkup(childPos, undefined, { ...child.attrs, scaffoldType: scaffold, scaffoldId: resultId });
                }
            });
        } else {
            tr.delete(pos, pos + node.nodeSize);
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

    handlersRef.current = { onSlash: openAt, onDecide: decide };

    if (!open) return null;
    const toggleSource = (source: SynthSource) => patchConfig('synthesize', {
        sourceItems: sources.some(s => s.id === source.id) ? sources.filter(s => s.id !== source.id) : [...sources, source],
    });

    return (
        <>
            {armedSkill === 'synthesize' && !busy && <PassageSelectLayer editor={editor} items={sources} onToggle={toggleSource} />}
            {createPortal(
                // Clicking a menu row keeps the cursor in the text box, so Enter still runs.
                <div
                    className={`editor-slash-inner${armedSkill ? ' is-armed' : ''}${armedSkill === 'synthesize' ? ' picks-sources' : ''}${busy ? ' is-busy' : ''}`}
                    style={armedSkill ? { '--accent': skillByKey[armedSkill].color } as CSSProperties : undefined}
                    onMouseDown={e => { if (!(e.target as HTMLElement).closest('input, textarea, a')) e.preventDefault(); }}
                >
                    <ScaffoldSlashComposer
                        surface="editor"
                        onExit={exit}
                        armedSkill={armedSkill}
                        chatInput={input}
                        onChatInput={setInput}
                        busy={busy}
                        noConversation={false}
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
