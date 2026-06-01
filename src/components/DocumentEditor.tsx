import { useEffect, useState, useRef } from 'react';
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
    Wand2, ArrowUpCircle, Edit3,
    GitMerge, PlusCircle, CheckSquare, Link as LinkIcon, Lightbulb,
    Bold, Italic, Underline as UnderlineIcon, Heading1, Heading2, Heading3, Sigma,
    X as XIcon, FileText, BookOpen, HelpCircle, Undo, Redo, Download
} from 'lucide-react';
import { TutorialView } from './TutorialView';

import { apiFetch } from '../services/api';
import { AuthButton } from './AuthGate';
import { stripLegacyRefsBlocks, mergeReferences, tagContent } from '../utils';
import { CitationMark } from '../tiptap/CitationMark';
import { ScaffoldAttributeExtension } from '../tiptap/ScaffoldAttributeExtension';
import type { RefEntry } from '../types';

export function DocumentEditor({ isBaseline = false }: { isBaseline?: boolean }) {
    const activeTabId = useEditorStore(state => state.activeTabId);
    const tabs = useEditorStore(state => state.tabs);
    const updateTabContent = useEditorStore(state => state.updateTabContent);
    const updateTabReferences = useEditorStore(state => state.updateTabReferences);
    const setActiveReferences = useUiStore(state => state.setActiveReferences);
    const addTab = useEditorStore(state => state.addTab);
    const closeTab = useEditorStore(state => state.closeTab);
    const setActiveTab = useEditorStore(state => state.setActiveTab);
    const addTrajectoryEvent = useEditorStore(state => state.addTrajectoryEvent);

    const openModal = useUiStore(state => state.openModal);
    const trajectoryMarkersVisible = useUiStore(state => state.trajectoryMarkersVisible);
    const openTutorialTab = useEditorStore(state => state.openTutorialTab);

    const [localSelectedText, setLocalSelectedText] = useState('');
    const [showExportMenu, setShowExportMenu] = useState(false);
    const exportMenuRef = useRef<HTMLDivElement>(null);
    const contentOnFocus = useRef<string>('');
    const lastEmitTime = useRef(0);

    const activeTab = tabs.find(t => t.id === activeTabId);

    const downloadTxt = () => {
        if (!editor || !activeTab) return;
        const text = editor.getText();
        const title = activeTab.title || 'document';
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${title}.txt`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    };

    const downloadPdf = () => {
        const originalTitle = document.title;
        document.title = activeTab?.title || 'document';
        window.print();
        setTimeout(() => {
            document.title = originalTitle;
        }, 100);
    };

    useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
                setShowExportMenu(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    // Initial empty tab if none exist
    useEffect(() => {
        if (tabs.length === 0) {
            const initialId = uuidv4();
            addTab({
                id: initialId,
                title: 'Untitled Document',
                content: '<h1>Start your research here...</h1><p></p>',
                historyCursor: null
            });
            setActiveTab(initialId);
        }
    }, [tabs.length, addTab, setActiveTab]);

    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                heading: { levels: [1, 2, 3] }
            }),
            MathExtension.configure({ evaluation: false }),
            Link.configure({ openOnClick: true, autolink: true, HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' } }),
            CitationMark,
            ScaffoldAttributeExtension,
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

            // Extract title from first h1
            const titleMatch = html.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
            const newTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled Document';

            // Throttle store updates slightly
            const now = Date.now();
            if (now - lastEmitTime.current > 500) {
                updateTabContent(activeTabId, html, newTitle);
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

            // Extract title again to be sure
            const titleMatch = finalContent.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
            const newTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled Document';

            updateTabContent(activeTabId, finalContent, newTitle);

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
        },
        onSelectionUpdate: ({ editor }) => {
            const text = editor.state.doc.textBetween(
                editor.state.selection.from,
                editor.state.selection.to,
                '\n'
            );
            setLocalSelectedText(text);
        }
    });

    // Sync editor content when active tab changes — always force-set to avoid stale content.
    // Strip any legacy references block from stored HTML before rendering.
    useEffect(() => {
        if (editor && activeTab && !activeTab.isTutorial) {
            editor.commands.setContent(stripLegacyRefsBlocks(activeTab.content || ''));
        }
    }, [activeTabId, editor]);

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
                        description: activeTab.content,
                        references: activeTab.references || []
                    })
                });
            } catch (err) {
                console.error("Autosave to graph failed:", err);
            }
        }, 1500);

        return () => clearTimeout(timer);
    }, [activeTab?.content, activeTab?.id, activeTab?.title, activeTab?.references]);

    // Handle incoming events from the Agent Operations
    useEffect(() => {
        const handleAppend = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, content: string, scaffoldType?: string, title?: string, refsStructured?: RefEntry[] }>;
            if (customEvent.detail.nodeId === activeTabId && editor) {
                const stateBefore = editor.getHTML();

                const scaffoldId = uuidv4();
                const content = customEvent.detail.scaffoldType
                    ? tagContent(customEvent.detail.content, customEvent.detail.scaffoldType, scaffoldId)
                    : customEvent.detail.content;
                editor.commands.insertContentAt(editor.state.doc.content.size - 1, content);
                const stateAfter = editor.getHTML();

                if (customEvent.detail.refsStructured && customEvent.detail.refsStructured.length) {
                    const merged = mergeReferences(activeTab?.references, customEvent.detail.refsStructured);
                    updateTabReferences(activeTabId, merged);
                    setActiveReferences(merged);
                }

                // Fix Bug 1: Update tab title from elaborate/AI operation if provided
                const newTitle = customEvent.detail.title;
                updateTabContent(activeTabId, stateAfter, newTitle || undefined);

                addTrajectoryEvent({
                    id: uuidv4(),
                    timestamp: Date.now(),
                    scaffoldType: customEvent.detail.scaffoldType || 'append',
                    level: 'idea',
                    stateBefore,
                    stateAfter,
                    parentId: activeTab!.historyCursor,
                    tabId: activeTabId
                });
            }
        };

        const handleReplace = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, content: string, scaffoldType?: string, refsStructured?: RefEntry[] }>;
            if (customEvent.detail.nodeId === activeTabId && editor) {
                const stateBefore = editor.getHTML();

                const scaffoldId = uuidv4();
                const content = customEvent.detail.scaffoldType
                    ? tagContent(customEvent.detail.content, customEvent.detail.scaffoldType, scaffoldId)
                    : customEvent.detail.content;
                editor.chain()
                    .focus()
                    .insertContentAt(
                        { from: editor.state.selection.from, to: editor.state.selection.to },
                        content
                    )
                    .run();

                const stateAfter = editor.getHTML();
                updateTabContent(activeTabId, stateAfter);

                if (customEvent.detail.refsStructured && customEvent.detail.refsStructured.length) {
                    const merged = mergeReferences(activeTab?.references, customEvent.detail.refsStructured);
                    updateTabReferences(activeTabId, merged);
                    setActiveReferences(merged);
                }

                addTrajectoryEvent({
                    id: uuidv4(),
                    timestamp: Date.now(),
                    scaffoldType: customEvent.detail.scaffoldType || 'replace',
                    level: 'text',
                    stateBefore,
                    stateAfter,
                    parentId: activeTab!.historyCursor,
                    tabId: activeTabId
                });
            }
        };

        const handleInsertAfter = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, content: string, scaffoldType?: string, refsStructured?: RefEntry[] }>;
            if (customEvent.detail.nodeId === activeTabId && editor) {
                if (customEvent.detail.refsStructured && customEvent.detail.refsStructured.length) {
                    const merged = mergeReferences(activeTab?.references, customEvent.detail.refsStructured);
                    updateTabReferences(activeTabId, merged);
                    setActiveReferences(merged);
                }
                const stateBefore = editor.getHTML();
                // $to.after() = position after the closing token of the current block,
                // so content is inserted as a new paragraph, not appended inline.
                const insertPos = editor.state.selection.$to.after();

                const scaffoldId = uuidv4();
                const content = customEvent.detail.scaffoldType
                    ? tagContent(customEvent.detail.content, customEvent.detail.scaffoldType, scaffoldId)
                    : customEvent.detail.content;
                editor.chain()
                    .focus()
                    .insertContentAt(insertPos, content)
                    .run();

                const stateAfter = editor.getHTML();

                updateTabContent(activeTabId, stateAfter);

                addTrajectoryEvent({
                    id: uuidv4(),
                    timestamp: Date.now(),
                    scaffoldType: customEvent.detail.scaffoldType || 'insert-after',
                    level: 'text',
                    stateBefore,
                    stateAfter,
                    parentId: activeTab!.historyCursor,
                    tabId: activeTabId
                });
            }
        };

        const handleSetContent = (e: Event) => {
            const customEvent = e as CustomEvent<string>;
            if (editor) {
                editor.commands.setContent(customEvent.detail || '');
            }
        };

        const handleUpdateTitle = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, title: string }>;
            if (customEvent.detail.nodeId === activeTabId && editor) {
                const { title } = customEvent.detail;
                const { doc } = editor.state;
                let headingFrom = -1;
                let headingTo = -1;
                // Find the first heading node and compute CONTENT positions only.
                // node.content.size = number of characters inside the heading.
                // headingFrom = offset + 1 (enter the node past its opening boundary)
                // headingTo   = offset + 1 + node.content.size (end of text, before closing boundary)
                // Using nodeSize - 1 was wrong — it included the closing boundary and caused
                // deleteRange to merge the heading with the next block, corrupting the document.
                doc.forEach((node, offset) => {
                    if (headingFrom === -1 && node.type.name === 'heading') {
                        headingFrom = offset + 1;
                        headingTo = offset + 1 + node.content.size;
                    }
                });
                if (headingFrom !== -1) {
                    // Select the heading text and replace it inline — setTextSelection + insertContent
                    // correctly inserts as inline text rather than wrapping in a block element.
                    editor.chain()
                        .focus()
                        .setTextSelection({ from: headingFrom, to: headingTo })
                        .insertContent(title)
                        .run();
                } else {
                    // No heading found — prepend a new h1 before any existing content
                    editor.commands.insertContentAt(0, `<h1>${title}</h1>`);
                }
            }
        };

        window.addEventListener('editor:append', handleAppend);
        window.addEventListener('editor:replace', handleReplace);
        window.addEventListener('editor:insert-after', handleInsertAfter);
        window.addEventListener('editor:set-content', handleSetContent);
        window.addEventListener('editor:update-title', handleUpdateTitle);
        return () => {
            window.removeEventListener('editor:append', handleAppend);
            window.removeEventListener('editor:replace', handleReplace);
            window.removeEventListener('editor:insert-after', handleInsertAfter);
            window.removeEventListener('editor:set-content', handleSetContent);
            window.removeEventListener('editor:update-title', handleUpdateTitle);
        };
    }, [editor, activeTabId, activeTab, updateTabContent, addTrajectoryEvent]);

    if (!editor || !activeTab) {
        return <div className="document-editor empty">Loading editor...</div>;
    }

    const hasDescription = editor.getText().length > 0;
    const hasTextSelected = Boolean(localSelectedText && localSelectedText.trim() !== '');

    return (
        <div className={`document-editor-container${trajectoryMarkersVisible ? ' trajectory-mode' : ''}`}>
            {/* Tab Navigation */}
            <div className="editor-tabs-bar">
                {tabs.map((tab) => (
                    <div
                        key={tab.id}
                        className={`editor-tab-item ${tab.id === activeTabId ? 'active' : ''}`}
                        onClick={() => setActiveTab(tab.id)}
                    >
                        {tab.isTutorial ? <BookOpen size={14} className="tab-icon" /> : <FileText size={14} className="tab-icon" />}
                        <span className="tab-title">{tab.title || 'Untitled'}</span>
                        {tabs.length > 1 && (
                            <button
                                className="tab-close-btn"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    closeTab(tab.id);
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
                }}>
                    <PlusCircle size={16} />
                </button>
                <button className="add-tab-btn" onClick={openTutorialTab} title="Open Tutorial">
                    <HelpCircle size={16} />
                </button>
                {/* Spacer to push auth button to the right */}
                <div style={{ flex: 1 }} />
                <AuthButton />
            </div>

            {activeTab.isTutorial ? <TutorialView /> : <>

                {/* Toolbar */}
                <div className="editor-toolbar">
                    {/* Basic Styling */}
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
                        <div className="toolbar-divider" />
                        <div style={{ position: 'relative' }} ref={exportMenuRef}>
                            <button onClick={() => setShowExportMenu(!showExportMenu)} title="Export Document" className={showExportMenu ? 'is-active' : ''}>
                                <Download size={16} /> Export
                            </button>
                            {showExportMenu && (
                                <div className="export-menu">
                                    <button onClick={() => { downloadTxt(); setShowExportMenu(false); }}>Download as TXT</button>
                                    <button onClick={() => { downloadPdf(); setShowExportMenu(false); }}>Download as PDF</button>
                                </div>
                            )}
                        </div>
                    </div>

                    {!isBaseline && (
                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                            <div className="toolbar-divider ai-divider-main" />

                            {/* AI Text Formatting */}
                            <div className={`toolbar-group ai-group ${!hasTextSelected ? 'disabled' : ''}`}>
                                <span className="toolbar-label">Concept</span>
                                <button disabled={!hasTextSelected} onClick={() => openModal('distill', activeTabId, localSelectedText)} title="Distill selected text"><Wand2 size={16} /> Distill</button>
                                <button disabled={!hasTextSelected} onClick={() => openModal('elevate', activeTabId, localSelectedText)} title="Elevate selected text"><ArrowUpCircle size={16} /> Elevate</button>
                                <button disabled={!hasTextSelected} onClick={() => openModal('revise', activeTabId, localSelectedText)} title="Revise selected text"><Edit3 size={16} /> Revise</button>
                            </div>

                            <div className="toolbar-divider" />

                            {/* AI Document Operations */}
                            <div className={`toolbar-group ai-group ${!hasDescription ? 'disabled' : ''}`}>
                                <span className="toolbar-label">Idea</span>
                                <button disabled={!hasDescription} onClick={() => openModal('elaborate', activeTabId)} title="Elaborate Document"><PlusCircle size={16} /> Elaborate</button>
                                <button disabled={!hasDescription} onClick={() => openModal('reframe', activeTabId)} title="Reframe Document"><GitMerge size={16} /> Reframe</button>
                                <button disabled={!hasDescription} onClick={() => openModal('critique', activeTabId)} title="Critique Document"><CheckSquare size={16} /> Critique</button>
                                <button disabled={!hasDescription} onClick={() => openModal('associate', activeTabId)} title="Associate/Dialogue"><LinkIcon size={16} /> Associate</button>
                                <button disabled={!hasDescription} onClick={() => openModal('think-outside-the-box', activeTabId)} title="Think Outside the Box"><Lightbulb size={16} /> Outside Box</button>
                            </div>
                        </div>
                    )}
                </div>

                {/* Editor Canvas */}
                <div className="editor-canvas">
                    <EditorContent editor={editor} className="tiptap-document" />
                </div>

            </>}
        </div>
    );
}
