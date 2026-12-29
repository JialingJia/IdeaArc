import { useEffect, useState, useRef, useCallback } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Underline from '@tiptap/extension-underline';
import { Table } from '@tiptap/extension-table';
import { TableRow } from '@tiptap/extension-table-row';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableCell } from '@tiptap/extension-table-cell';
import { MathExtension } from '@aarkue/tiptap-math-extension';
import { useEditorStore } from '../store/useEditorStore';
import { useUiStore } from '../store/useUiStore';
import { v4 as uuidv4 } from 'uuid';
import {
    Bold, Italic, Underline as UnderlineIcon, Heading1, Heading2, Heading3, Sigma,
    List, ListOrdered,
    X as XIcon, FileText, BookOpen, Undo, Redo, PlusCircle, Trash2,
    MessageSquare, Download, HelpCircle, Lightbulb, ArrowLeft
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { TutorialView } from './TutorialView';
import { AutoRunNode } from '../tiptap/AutoRunNode';
import { EditorScaffoldLayer, type EditorScaffoldHandlers } from './EditorScaffoldLayer';
import { ScaffoldSwitch } from './ScaffoldSwitch';
import { HeaderMenu, HeaderMenuItem } from './HeaderMenu';
import { EXAMPLE_IDEAS, exampleToHtml, type ExampleIdea } from '../data/exampleIdeas';

import { BLANK_DOCUMENT, UNTITLED } from '../docTitle';
import { apiFetch } from '../services/api';
import { purgeSession } from '../services/session';
import { AuthButton } from './AuthGate';
import { downloadLogs, logFinalContent } from '../services/logger';
import { stripLegacyRefsBlocks, withoutPendingResults } from '../utils';
import { CitationMark } from '../tiptap/CitationMark';
import { ScaffoldAttributeExtension } from '../tiptap/ScaffoldAttributeExtension';
import { HeadingFoldExtension, foldKey } from '../tiptap/HeadingFoldExtension';
import { MermaidExtension } from '../tiptap/MermaidExtension';
import { SynthPassageDecoration } from '../tiptap/SynthPassageDecoration';
import { SlashScaffoldExtension } from '../tiptap/SlashScaffoldExtension';
import { ScaffoldResultNode } from '../tiptap/ScaffoldResultNode';

export function DocumentEditor() {
    const navigate = useNavigate();
    const activeTabId = useEditorStore(state => state.activeTabId);
    const tabs = useEditorStore(state => state.tabs);
    const updateTabContent = useEditorStore(state => state.updateTabContent);
    const updateTabReferences = useEditorStore(state => state.updateTabReferences);
    const setActiveReferences = useUiStore(state => state.setActiveReferences);
    const addTab = useEditorStore(state => state.addTab);
    const closeTab = useEditorStore(state => state.closeTab);
    const setActiveTab = useEditorStore(state => state.setActiveTab);
    const addTrajectoryEvent = useEditorStore(state => state.addTrajectoryEvent);

    // The editor store persists through async (Firestore-backed) storage, so it
    // mounts with the default empty state and fills in saved tabs a tick later.
    // We track when that hydration has finished so the auto-create effect below
    // can tell a genuinely empty store from one that simply hasn't loaded yet —
    // creating a blank tab during the load window would overwrite saved ideas.
    const [hydrated, setHydrated] = useState(() => useEditorStore.persist.hasHydrated());
    useEffect(() => useEditorStore.persist.onFinishHydration(() => setHydrated(true)), []);

    const trajectoryMarkersVisible = useUiStore(state => state.trajectoryMarkersVisible);
    const scaffoldsEnabled = useUiStore(state => state.scaffoldsEnabled);
    const [showTutorial, setShowTutorial] = useState(false);
    // The tab being renamed, and the name typed so far.
    const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
    const contentOnFocus = useRef<string>('');
    const lastEmitTime = useRef(0);
    // The extensions are created once, so they reach the scaffold layer through a ref.
    const scaffoldHandlers = useRef<EditorScaffoldHandlers | null>(null);
    const [scaffoldBusy, setScaffoldBusy] = useState(false);
    const onScaffoldWrote = useCallback((html: string | ((before: string) => string)) => {
        contentOnFocus.current = typeof html === 'string' ? html : html(contentOnFocus.current);
    }, []);

    const activeTab = tabs.find(t => t.id === activeTabId);


    // Initial empty tab if none exist
    useEffect(() => {
        // Wait for persisted state to load before deciding the store is empty,
        // otherwise this races the async hydration and clobbers saved ideas.
        if (hydrated && tabs.length === 0) {
            const initialId = uuidv4();
            addTab({
                id: initialId,
                title: UNTITLED,
                content: BLANK_DOCUMENT,
                historyCursor: null
            });
            setActiveTab(initialId);
        }
    }, [hydrated, tabs.length, addTab, setActiveTab]);

    // The tutorial tab is hidden from the tab bar. If a tutorial tab persisted from
    // a prior session happens to be the active one on load, move focus to a real
    // idea tab so the hidden view isn't left showing.
    useEffect(() => {
        if (activeTab?.isTutorial) {
            const realTab = tabs.find(t => !t.isTutorial);
            if (realTab) setActiveTab(realTab.id);
        }
    }, [activeTab?.isTutorial, tabs, setActiveTab]);

    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                heading: { levels: [1, 2, 3, 4] }
            }),
            MathExtension.configure({ evaluation: false }),
            Link.configure({ openOnClick: true, autolink: true, HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' } }),
            CitationMark,
            ScaffoldAttributeExtension,
            HeadingFoldExtension,
            MermaidExtension,
            SynthPassageDecoration,
            SlashScaffoldExtension.configure({ onSlash: pos => scaffoldHandlers.current?.onSlash(pos) ?? false }),
            ScaffoldResultNode.configure({ onDecide: (id, decision, ratings) => scaffoldHandlers.current?.onDecide(id, decision, ratings) }),
            AutoRunNode.configure({ onAction: (id, action) => scaffoldHandlers.current?.onAutoRun(id, action) }),
            Underline,
            Table.configure({ resizable: false }),
            TableRow,
            TableHeader,
            TableCell,
        ],
        content: activeTab?.content || '',
        onUpdate: ({ editor }) => {
            if (!activeTabId) return;
            if (activeTab?.isTutorial) return;
            const html = editor.getHTML();

            // Throttle store updates slightly
            const now = Date.now();
            if (now - lastEmitTime.current > 500) {
                updateTabContent(activeTabId, html);
                lastEmitTime.current = now;
            }
        },
        onFocus: ({ editor }) => {
            contentOnFocus.current = editor.getHTML();
        },
        onBlur: ({ editor }) => {
            if (!activeTabId) return;
            if (activeTab?.isTutorial) return;
            const finalContent = editor.getHTML();

            updateTabContent(activeTabId, finalContent);

            // Manual Edit Tracking
            if (finalContent !== contentOnFocus.current) {
                const trajectoryNodes = useEditorStore.getState().trajectoryNodes;
                const updateTrajectoryEventContent = useEditorStore.getState().updateTrajectoryEventContent;
                const currentCursor = activeTab?.historyCursor;
                const lastEvent = currentCursor ? trajectoryNodes[currentCursor] : null;

                if (lastEvent && lastEvent.scaffoldType === 'manual' && lastEvent.tabId === activeTabId) {
                    // Upsert: Update the existing manual event if it's the most recent one for this tab
                    updateTrajectoryEventContent(lastEvent.id, finalContent);
                } else {
                    // Create new manual event
                    addTrajectoryEvent({
                        id: uuidv4(),
                        timestamp: Date.now(),
                        scaffoldType: 'manual',
                        level: 'idea',
                        stateBefore: contentOnFocus.current,
                        stateAfter: finalContent,
                        parentId: currentCursor || null,
                        tabId: activeTabId
                    });
                }
            }
        }
    });

    // Normalize stored HTML for the editor: drop legacy refs blocks, and unwrap the
    // annotation highlights left by an earlier version of the editor. Shared by the
    // tab-switch loader and the external-change sync below so both produce identical
    // content (otherwise the sync would see a difference that isn't there).
    const buildEditorContent = useCallback((raw: string | undefined) =>
        stripLegacyRefsBlocks(raw || '')
            .replace(/<span[^>]+data-annotation-id="[^"]*"[^>]*>(.*?)<\/span>/gs, '$1'), []);

    // Load the active tab's content whenever the tab changes.
    useEffect(() => {
        if (editor && activeTab && !activeTab.isTutorial) {
            const stripped = buildEditorContent(activeTab.content);
            editor.commands.setContent(stripped);

            // Re-collapse superseded originals on (re)load — fold state is ephemeral,
            // so seed the fold set from the persisted data-superseded markers.
            const supersededSids = new Set<string>();
            editor.state.doc.forEach(node => {
                if (node.attrs?.superseded) supersededSids.add(node.attrs.superseded);
            });
            if (supersededSids.size) {
                const foldSet = new Set<number>();
                const seen = new Set<string>();
                editor.state.doc.forEach((node, off) => {
                    const sid = node.attrs?.scaffoldId;
                    // Fold only the first heading per scaffold (the title), not
                    // output subsection headings that share the same scaffoldId.
                    if (node.type.name === 'heading' && sid && supersededSids.has(sid) && !seen.has(sid)) {
                        seen.add(sid);
                        foldSet.add(off);
                    }
                });
                if (foldSet.size) editor.view.dispatch(editor.state.tr.setMeta(foldKey, foldSet));
            }
        }
    }, [activeTabId, editor]);

    // Reflect EXTERNAL content changes into the live editor. The loader above only
    // fires on tab switch (deps: activeTabId), so when another browser tab appends
    // to this same idea — e.g. the chat tab's "Add to editor" propagating here via
    // the cross-tab store sync — the store's content updates but the mounted editor
    // wouldn't repaint. Re-seed it whenever the stored content diverges from what's
    // on screen. Guards:
    //   • !isFocused — never disrupt the user's own in-progress typing (local edits
    //     round-trip through onUpdate and already match, so there's nothing to do).
    //   • setContent(..., false) — don't emit an update, so this can't loop back
    //     into the store and re-trigger itself.
    useEffect(() => {
        if (!editor || editor.isDestroyed || !activeTab || activeTab.isTutorial) return;
        if (editor.isFocused) return;
        const incoming = buildEditorContent(activeTab.content);
        if (incoming !== editor.getHTML()) {
            editor.commands.setContent(incoming, { emitUpdate: false });
        }
    }, [activeTab?.content, editor, buildEditorContent]);

    // Publish active tab's references to the floating panel.
    useEffect(() => {
        setActiveReferences(activeTab?.references || []);
    }, [activeTabId, activeTab?.references, setActiveReferences]);

    // Delegated click handler: open refs panel when user clicks an inline citation.
    useEffect(() => {
        if (!editor || editor.isDestroyed) return;
        let root: HTMLElement | null = null;
        try { root = editor.view?.dom as HTMLElement | null; } catch { root = null; }
        if (!root) return;
        const onClick = (e: Event) => {
            const target = e.target as HTMLElement | null;
            if (!target) return;
            const cite = target.closest('cite.inline-citation') as HTMLElement | null;
            if (!cite) return;
            const pid = cite.getAttribute('data-paper-id');
            if (!pid) return;
            e.preventDefault();
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent('refs:focus', { detail: { paperId: pid } }));
        };
        root.addEventListener('click', onClick);
        return () => { root?.removeEventListener('click', onClick); };
    }, [editor]);

    const commitRename = () => {
        const tab = tabs.find(t => t.id === renaming?.id);
        const name = renaming?.name.trim();
        if (tab && name) updateTabContent(tab.id, tab.content, name);
        setRenaming(null);
    };

    // Opens in a new document, so the current one is untouched.
    const loadExample = (example: ExampleIdea) => {
        const id = uuidv4();
        addTab({ id, title: example.title, content: exampleToHtml(example), historyCursor: null });
        setActiveTab(id);
        setShowTutorial(false);
    };

    const handleClearSession = async () => {
        if (!activeTabId || !editor) return;
        if (!window.confirm('Clear this document? This will erase its text and the knowledge graph for this idea.')) return;

        editor.commands.setContent(BLANK_DOCUMENT);
        updateTabContent(activeTabId, BLANK_DOCUMENT);
        updateTabReferences(activeTabId, []);
        setActiveReferences([]);
        await purgeSession(activeTabId);
    };

    // Scaffold hover effect: highlight all paragraphs from the same operation.
    // We reveal the group's vertical bars by injecting a stylesheet rule keyed
    // by data-scaffold-id rather than toggling a DOM attribute — ProseMirror's
    // DOM observer redraws paragraph nodes and strips any attribute it doesn't
    // track (e.g. data-hover), so attribute toggling never sticks.
    useEffect(() => {
        const STYLE_ID = 'scaffold-hover-style';
        let currentId: string | null = null;
        const getStyleEl = () => {
            let s = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
            if (!s) {
                s = document.createElement('style');
                s.id = STYLE_ID;
                document.head.appendChild(s);
            }
            return s;
        };
        const clear = () => {
            if (currentId === null) return;
            currentId = null;
            const s = document.getElementById(STYLE_ID);
            if (s) s.textContent = '';
        };
        const onMouseOver = (e: MouseEvent) => {
            const block = (e.target as HTMLElement).closest('[data-scaffold-id]') as HTMLElement | null;
            if (!block) return;
            const id = block.getAttribute('data-scaffold-id');
            // scaffoldId is a uuid; guard the selector against any stray characters
            if (!id || !/^[\w-]+$/.test(id) || id === currentId) return;
            currentId = id;
            getStyleEl().textContent =
                `.trajectory-mode .tiptap-document .ProseMirror [data-scaffold-id="${id}"]::before { opacity: 1; }`;
        };
        const onMouseOut = (e: MouseEvent) => {
            const related = e.relatedTarget as HTMLElement | null;
            if (related?.closest('[data-scaffold-id]')) return;
            clear();
        };
        document.addEventListener('mouseover', onMouseOver);
        document.addEventListener('mouseout', onMouseOut);
        return () => {
            document.removeEventListener('mouseover', onMouseOver);
            document.removeEventListener('mouseout', onMouseOut);
            clear();
        };
    }, [editor]);

    // Autosave sync to backend Knowledge Graph
    useEffect(() => {
        if (!activeTab) return;
        const timer = setTimeout(async () => {
            if (!activeTab.content) return;
            try {
                // For backend, we pass the raw HTML as description and the title
                await apiFetch('/api/graph/node/upsert', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        nodeId: activeTab.id,
                        title: activeTab.title || 'Document',
                        description: withoutPendingResults(activeTab.content),
                        references: activeTab.references || []
                    })
                });
            } catch (err) {
                console.error("Autosave to graph failed:", err);
            }
        }, 1500);

        return () => clearTimeout(timer);
    }, [activeTab?.content, activeTab?.id, activeTab?.title, activeTab?.references]);

    // Restoring an earlier version replaces the document (see restoreAsNewVersion).
    useEffect(() => {
        const handleSetContent = (e: Event) => {
            editor?.commands.setContent((e as CustomEvent<string>).detail || '');
        };
        window.addEventListener('editor:set-content', handleSetContent);
        return () => window.removeEventListener('editor:set-content', handleSetContent);
    }, [editor]);

    if (!editor || !activeTab) {
        return <div className="document-editor empty">Loading editor...</div>;
    }

    return (
        <div className={`document-editor-container${trajectoryMarkersVisible ? ' trajectory-mode' : ''}`}>
            {/* Tab navigation. A tutorial tab saved by an earlier version stays hidden. */}
            <div className="editor-tabs-bar">
                {tabs.filter(t => !t.isTutorial).map((tab) => (
                    <div
                        key={tab.id}
                        className={`editor-tab-item ${tab.id === activeTabId ? 'active' : ''}`}
                        onClick={() => { setActiveTab(tab.id); setShowTutorial(false); }}
                    >
                        {tab.isTutorial ? <BookOpen size={14} className="tab-icon" /> : <FileText size={14} className="tab-icon" />}
                        {renaming?.id === tab.id ? (
                            <input
                                className="chat-conversation-rename"
                                autoFocus
                                aria-label="Document name"
                                value={renaming.name}
                                onChange={(e) => setRenaming({ id: tab.id, name: e.target.value })}
                                onClick={(e) => e.stopPropagation()}
                                onBlur={commitRename}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') commitRename();
                                    if (e.key === 'Escape') setRenaming(null);
                                }}
                            />
                        ) : (
                            <span
                                className="tab-title"
                                title={`${tab.title || 'Untitled'} (double-click to rename)`}
                                onDoubleClick={() => setRenaming({ id: tab.id, name: tab.title })}
                            >
                                {tab.title || 'Untitled'}
                            </span>
                        )}
                        {tabs.length > 1 && (
                            <button
                                className="tab-close-btn"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    closeTab(tab.id);
                                    // The tutorial tab is a view, not an idea — it owns no backend state.
                                    if (!tab.isTutorial) purgeSession(tab.id);
                                }}
                            >
                                <XIcon size={12} />
                            </button>
                        )}
                    </div>
                ))}
                <button className="add-tab-btn" onClick={() => {
                    const id = uuidv4();
                    addTab({
                        id,
                        title: 'New Idea',
                        content: '<h1>New Idea</h1><p></p>',
                        historyCursor: null
                    });
                    setActiveTab(id);
                    setShowTutorial(false);
                }}>
                    <PlusCircle size={16} />
                </button>
                {/* Spacer to push auth button to the right */}
                <div style={{ flex: 1 }} />
                <AuthButton />
            </div>

            {activeTab.isTutorial ? <TutorialView /> : <>

                {/* Toolbar */}
                <div className="editor-toolbar">
                    {showTutorial ? (
                        <button type="button" className="chat-header-back" onClick={() => setShowTutorial(false)}>
                            <ArrowLeft size={14} /> Back to document
                        </button>
                    ) : (
                    <div className="toolbar-group styling-group">
                        <button onClick={() => editor.chain().focus().toggleBold().run()} className={editor.isActive('bold') ? 'is-active' : ''} title="Bold">
                            <Bold size={16} />
                        </button>
                        <button onClick={() => editor.chain().focus().toggleItalic().run()} className={editor.isActive('italic') ? 'is-active' : ''} title="Italic">
                            <Italic size={16} />
                        </button>
                        <button onClick={() => editor.chain().focus().toggleUnderline().run()} className={editor.isActive('underline') ? 'is-active' : ''} title="Underline">
                            <UnderlineIcon size={16} />
                        </button>
                        <div className="toolbar-divider" />
                        <button onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()} className={editor.isActive('heading', { level: 1 }) ? 'is-active' : ''} title="Heading 1">
                            <Heading1 size={16} />
                        </button>
                        <button onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()} className={editor.isActive('heading', { level: 2 }) ? 'is-active' : ''} title="Heading 2">
                            <Heading2 size={16} />
                        </button>
                        <button onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()} className={editor.isActive('heading', { level: 3 }) ? 'is-active' : ''} title="Heading 3">
                            <Heading3 size={16} />
                        </button>
                        <div className="toolbar-divider" />
                        <button onClick={() => editor.chain().focus().toggleBulletList().run()} className={editor.isActive('bulletList') ? 'is-active' : ''} title="Bullet List">
                            <List size={16} />
                        </button>
                        <button onClick={() => editor.chain().focus().toggleOrderedList().run()} className={editor.isActive('orderedList') ? 'is-active' : ''} title="Numbered List">
                            <ListOrdered size={16} />
                        </button>
                        <div className="toolbar-divider" />
                        <button onClick={() => editor.chain().focus().insertContent('$$E=mc^2$$').run()} title="Insert Math Block">
                            <Sigma size={16} />
                        </button>
                        <div className="toolbar-divider" />
                        <button
                            onClick={() => editor.chain().focus().undo().run()}
                            disabled={!editor.can().undo()}
                            title="Undo"
                        >
                            <Undo size={16} />
                        </button>
                        <button
                            onClick={() => editor.chain().focus().redo().run()}
                            disabled={!editor.can().redo()}
                            title="Redo"
                        >
                            <Redo size={16} />
                        </button>
                    </div>
                    )}

                    {/* Same switch and menu, in the same order, as the chat header. */}
                    <div className="session-actions">
                        <ScaffoldSwitch busy={scaffoldBusy} />
                        <HeaderMenu>
                            <HeaderMenuItem icon={<MessageSquare size={14} />} onClick={() => navigate('/chat')} title="Switch to the chat interface">
                                Chat
                            </HeaderMenuItem>
                            <HeaderMenuItem
                                icon={showTutorial ? <XIcon size={14} /> : <HelpCircle size={14} />}
                                onClick={() => setShowTutorial(v => !v)}
                                title={scaffoldsEnabled ? 'How the scaffolding moves work' : 'A guide to the seven scaffolding moves'}
                            >
                                {showTutorial ? 'Close ' : ''}{scaffoldsEnabled ? 'Tutorial' : 'Cheatsheet'}
                            </HeaderMenuItem>
                            <HeaderMenuItem
                                icon={<Download size={14} />}
                                onClick={async () => {
                                    // Snapshot the final idea (current editor body) before export.
                                    logFinalContent(activeTabId, activeTab?.title || '', editor?.getHTML() ?? activeTab?.content ?? '');
                                    const count = await downloadLogs(activeTabId);
                                    if (count === 0) alert('No log data to download for this idea yet.');
                                }}
                                title="Download log data for this idea"
                            >
                                Download logs
                            </HeaderMenuItem>
                            <div className="header-menu-section">Example ideas</div>
                            {EXAMPLE_IDEAS.map((ex) => (
                                <HeaderMenuItem key={ex.title} icon={<Lightbulb size={14} />} onClick={() => loadExample(ex)} title="Load this example in a new document">
                                    {ex.title}
                                </HeaderMenuItem>
                            ))}
                            <div className="header-menu-divider" />
                            <HeaderMenuItem danger icon={<Trash2 size={14} />} onClick={handleClearSession} title="Clear this document (text, knowledge graph)">
                                Clear document
                            </HeaderMenuItem>
                        </HeaderMenu>
                    </div>

                </div>

                {showTutorial && <TutorialView variant={scaffoldsEnabled ? 'editor' : 'editor-cheatsheet'} />}

                {/* Editor canvas. Hidden rather than unmounted behind the tutorial, so a
                    scaffold that is running carries on. */}
                <div className="editor-canvas" style={{ position: 'relative', display: showTutorial ? 'none' : undefined }}>
                    <EditorScaffoldLayer
                        editor={editor}
                        tabId={activeTab.id}
                        handlersRef={scaffoldHandlers}
                        onBusyChange={setScaffoldBusy}
                        onDocumentWritten={onScaffoldWrote}
                    />
                    <EditorContent editor={editor} className={`tiptap-document${scaffoldsEnabled ? ' has-slash' : ''}`} />
                </div>

            </>}
        </div>
    );
}
