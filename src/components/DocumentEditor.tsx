import { useEffect, useLayoutEffect, useState, useRef, useCallback } from 'react';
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
import { useAnnotationStore } from '../store/useAnnotationStore';
import { v4 as uuidv4 } from 'uuid';
import {
    Bold, Italic, Underline as UnderlineIcon, Heading1, Heading2, Heading3, Sigma,
    List, ListOrdered,
    X as XIcon, FileText, BookOpen, HelpCircle, Undo, Redo, PlusCircle, Trash2,
    Sparkles, Loader2, RefreshCw, Check, ChevronLeft, ChevronRight, MessageSquare, Download
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { TutorialView } from './TutorialView';
import { ExampleMenu } from './ExampleMenu';
import { exampleToHtml, type ExampleIdea } from '../data/exampleIdeas';
import { FloatingAnnotationMenu } from './FloatingAnnotationMenu';
import { PassageSelectLayer } from './PassageSelectLayer';

import { apiFetch } from '../services/api';
import { purgeSession } from '../services/session';
import { AuthButton } from './AuthGate';
import { downloadLogs, logFinalContent } from '../services/logger';
import { stripLegacyRefsBlocks, mergeReferences, tagContent } from '../utils';
import { CitationMark } from '../tiptap/CitationMark';
import { AnnotationMark } from '../tiptap/AnnotationMark';
import { ScaffoldAttributeExtension } from '../tiptap/ScaffoldAttributeExtension';
import { HeadingFoldExtension, foldKey } from '../tiptap/HeadingFoldExtension';
import { SuggestionGhostExtension, suggestionKey } from '../tiptap/SuggestionGhostExtension';
import { MermaidExtension } from '../tiptap/MermaidExtension';
import { SynthPassageDecoration } from '../tiptap/SynthPassageDecoration';
import { findTextRange } from '../tiptap/findTextRange';
import mermaid from 'mermaid';
import { useSuggestionStore } from '../store/useSuggestionStore';
import { applyAnnotationMark, pregenerateAnnotation } from '../annotationActions';
import { useAgentPipeline } from '../hooks/useAgentPipeline';
import type { RefEntry, Suggestion, FunctionType, AnnotationConfig } from '../types';
import { SCAFFOLD_MODE } from '../types';
import { SKILL_COLORS } from '../skills';

// Underline/dot colors per scaffolding function come from the shared registry.
const SUGGESTION_COLORS = SKILL_COLORS;

const VALID_CRITIQUE_SETS = ['creativity', 'research', 'heilmeier'];

// Initialize mermaid once at module load. startOnLoad:false — the MermaidView
// NodeView invokes render() manually; securityLevel:'strict' sandboxes the
// LLM-generated diagram source.
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });

// Translate the model's per-suggestion `config` (from suggest_scaffolds) into the
// AnnotationConfig shape the Configure tab renders. Only options-independent fields
// are seeded here; decompose concepts / frame framing are chosen after pre-generation.
function mapSuggestionConfig(functionType: FunctionType, cfg: Record<string, any>): Partial<AnnotationConfig> {
    cfg = cfg || {};
    switch (functionType) {
        case 'frame':
            return typeof cfg.refinement === 'string' && cfg.refinement.trim()
                ? { refinement: cfg.refinement.trim() } : {};
        case 'elaborate':
            return typeof cfg.motivation === 'string' && cfg.motivation.trim()
                ? { motivation: cfg.motivation.trim() } : {};
        case 'synthesize':
            return typeof cfg.direction === 'string' && cfg.direction.trim()
                ? { direction: cfg.direction.trim() } : {};
        case 'associate':
        case 'thinkOutsideBox':
            return typeof cfg.seed === 'string' && cfg.seed.trim()
                ? { seed: cfg.seed.trim() } : {};
        case 'critique': {
            if (cfg.mode === 'freeform' && typeof cfg.freeformPrompt === 'string' && cfg.freeformPrompt.trim()) {
                return { mode: 'freeform', freeformPrompt: cfg.freeformPrompt.trim() };
            }
            const sets = Array.isArray(cfg.selectedSets)
                ? cfg.selectedSets.filter((s: any) => VALID_CRITIQUE_SETS.includes(s))
                : [];
            return sets.length ? { mode: 'direct', selectedSets: sets } : {};
        }
        case 'decompose':
        default:
            return {};
    }
}

export function DocumentEditor({ isBaseline = false }: { isBaseline?: boolean }) {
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
    const openTutorialTab = useEditorStore(state => state.openTutorialTab);
    const setActiveAnnotationId = useAnnotationStore(state => state.setActiveAnnotationId);
    const setActiveSidebarTab = useAnnotationStore(state => state.setActiveSidebarTab);
    // Re-enable alongside the commented-out "Auto-develop" button below.
    // const agentRunning = useAnnotationStore(state => state.runState === 'running');

    const [_localSelectedText, setLocalSelectedText] = useState('');
    const contentOnFocus = useRef<string>('');
    const lastEmitTime = useRef(0);

    // Scaffolding suggestions
    const suggestions = useSuggestionStore(state => state.suggestions);
    const suggestionsLoading = useSuggestionStore(state => state.loading);
    const tabSuggestions = suggestions.filter(s => s.tabId === activeTabId);
    // Interactive hover card over a suggested span (rationale + outcome + Apply).
    // `list` holds every suggestion overlapping the hovered point so the user can
    // page through them; `index` is the one currently shown. A layout effect
    // measures the rendered card to flip it above/below the span as needed.
    const [hoverSug, setHoverSug] = useState<{
        anchorTop: number; anchorBottom: number; left: number;
        top: number; placement: 'top' | 'bottom'; list: Suggestion[]; index: number;
    } | null>(null);
    const hoverModalRef = useRef<HTMLDivElement | null>(null);

    const activeTab = tabs.find(t => t.id === activeTabId);


    // Initial empty tab if none exist
    useEffect(() => {
        // Wait for persisted state to load before deciding the store is empty,
        // otherwise this races the async hydration and clobbers saved ideas.
        if (hydrated && tabs.length === 0) {
            const initialId = uuidv4();
            addTab({
                id: initialId,
                title: 'Untitled Document',
                content: '<h1>Start your research here...</h1><p></p>',
                historyCursor: null
            });
            setActiveTab(initialId);
        }
    }, [hydrated, tabs.length, addTab, setActiveTab]);

    // In the plain (baseline) condition the tutorial tab is hidden from the tab
    // bar. If a tutorial tab persisted from a prior scaffold session happens to be
    // the active one on load, move focus to a real idea tab so the hidden view
    // isn't left showing.
    useEffect(() => {
        if (!isBaseline) return;
        if (activeTab?.isTutorial) {
            const realTab = tabs.find(t => !t.isTutorial);
            if (realTab) setActiveTab(realTab.id);
        }
    }, [isBaseline, activeTab?.isTutorial, tabs, setActiveTab]);

    const editor = useEditor({
        extensions: [
            StarterKit.configure({
                heading: { levels: [1, 2, 3, 4] }
            }),
            MathExtension.configure({ evaluation: false }),
            Link.configure({ openOnClick: true, autolink: true, HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' } }),
            CitationMark,
            AnnotationMark,
            ScaffoldAttributeExtension,
            HeadingFoldExtension,
            SuggestionGhostExtension,
            MermaidExtension,
            SynthPassageDecoration,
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

    // Live visualizer for the autonomous (LLM-driven) scaffolding pipeline. Listens for
    // the 'agent-pipeline:start' window event (dispatched by the sidebar Auto-develop
    // button) and drives the existing annotation/pipeline UI from the backend SSE stream.
    useAgentPipeline(editor, activeTabId);

    // Sync editor content when active tab changes — always force-set to avoid stale content.
    // Strip legacy refs blocks AND only *dangling* annotation marks (ids with no backing
    // store data for this tab). Marks that still have a live annotation are preserved so
    // annotations don't disappear when switching tabs.
    // Normalize stored HTML for the editor: drop legacy refs blocks and any
    // *dangling* annotation marks (ids with no backing store data for this tab).
    // Shared by the tab-switch loader and the external-change sync below so both
    // produce byte-identical content (otherwise the sync would false-positive).
    const buildEditorContent = useCallback((raw: string | undefined) => {
        const validIds = new Set(
            useAnnotationStore.getState().annotations
                .filter(a => a.tabId === activeTabId)
                .map(a => a.id)
        );
        return stripLegacyRefsBlocks(raw || '')
            .replace(/<span[^>]+data-annotation-id="([^"]*)"[^>]*>(.*?)<\/span>/gs,
                (match, id, inner) => (validIds.has(id) ? match : inner));
    }, [activeTabId]);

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

    // Delegated click handler: open annotation config panel in sidebar when user clicks an annotated span.
    useEffect(() => {
        if (!editor || editor.isDestroyed) return;
        let root: HTMLElement | null = null;
        try { root = editor.view?.dom as HTMLElement | null; } catch { root = null; }
        if (!root) return;
        const onClick = (e: Event) => {
            const target = e.target as HTMLElement | null;
            if (!target) return;
            const span = target.closest('span.annotation-mark') as HTMLElement | null;
            if (!span) return;
            const annotationId = span.getAttribute('data-annotation-id');
            if (!annotationId) return;
            e.preventDefault();
            e.stopPropagation();
            // Build the overlap group at the click point so the Configure pager can
            // step through all annotations stacked on the same span.
            const me = e as MouseEvent;
            const coords = editor.view.posAtCoords({ left: me.clientX, top: me.clientY });
            let group = coords ? annotationGroupAt(coords.pos) : [];
            if (!group.includes(annotationId)) group = [annotationId];
            useAnnotationStore.getState().setOverlapGroup(group);
            setActiveAnnotationId(annotationId);
        };
        root.addEventListener('click', onClick);
        return () => { root?.removeEventListener('click', onClick); };
    }, [editor, setActiveAnnotationId]);

    // Load a ready-made example idea into a fresh tab (tool-learning phase). A new tab
    // keeps the participant's current work untouched.
    const loadExample = (e: ExampleIdea) => {
        const id = uuidv4();
        addTab({ id, title: e.title, content: exampleToHtml(e), historyCursor: null });
        setActiveTab(id);
    };

    // Fix 1: Clear entire session — editor content, annotations, references, backend KG
    const handleClearSession = async () => {
        if (!activeTabId || !editor) return;
        if (!window.confirm('Clear this session? This will erase the editor content, all annotations, and the knowledge graph for this idea.')) return;

        const blank = '<h1>Start your research here...</h1><p></p>';
        editor.commands.setContent(blank);
        updateTabContent(activeTabId, blank, 'Untitled Document');
        updateTabReferences(activeTabId, []);
        setActiveReferences([]);
        useAnnotationStore.getState().removeAnnotationsForTab(activeTabId);
        useAnnotationStore.getState().resetPipelineState();
        // Suggestions point at spans in the text we just erased.
        useSuggestionStore.getState().clearSuggestions();
        await purgeSession(activeTabId);
    };

    // --- Scaffolding suggestions ---
    const fetchSuggestions = async (excludeTexts: string[] = []) => {
        if (!activeTabId || !editor) return;
        const { setSuggestions, setLoading, clearSuggestions } = useSuggestionStore.getState();
        const html = editor.getHTML();
        const titleMatch = html.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
        const itemTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled';
        // Suggest reads only LIVE text: skip the collapsed annotated-text
        // references (data-superseded) so it never re-suggests on text that has
        // already been scaffolded. The visible original sentence stays live.
        const liveParts: string[] = [];
        editor.state.doc.forEach(node => {
            if (!node.attrs?.superseded) liveParts.push(node.textContent);
        });
        const itemDesc = liveParts.filter(Boolean).join('\n\n'); // plain text → reliable verbatim matching

        setLoading(true);
        try {
            const res = await apiFetch('/api/agent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'suggest_scaffolds',
                    nodeContent: { title: itemTitle, description: itemDesc },
                    userInput: { nodeId: activeTabId, excludeTexts },
                }),
            });
            const data = await res.json();
            const items: any[] = data.payload?.output || [];
            // Only keep suggestions whose span is locatable in LIVE text — a ghost
            // underline is rendered via findTextRange, so unlocatable or superseded
            // spans would be counted in the banner but never shown. Filter them out
            // so the count always matches the highlights the user can act on.
            const isLiveSpan = (text: string): boolean => {
                if (!text) return false;
                const r = findTextRange(editor.state.doc, text);
                if (!r) return false;
                const $pos = editor.state.doc.resolve(r.from);
                for (let d = $pos.depth; d >= 1; d--) {
                    if ($pos.node(d).attrs?.superseded) return false;
                }
                return true;
            };
            // Renumber priorities sequentially (1..N) after filtering so the
            // model's original 1..M numbering doesn't leave gaps (e.g. a "#6"
            // card when only 5 locatable suggestions remain).
            const mapped: Suggestion[] = items
                .filter(it => isLiveSpan(it.selectedText))
                .sort((a, b) => (typeof a.priority === 'number' ? a.priority : 999) - (typeof b.priority === 'number' ? b.priority : 999))
                .map((it, idx) => ({
                    id: uuidv4(),
                    tabId: activeTabId,
                    selectedText: it.selectedText,
                    functionType: it.functionType,
                    rationale: it.rationale || '',
                    expectedOutcome: it.expectedOutcome || '',
                    priority: idx + 1,
                    config: (it.config && typeof it.config === 'object') ? it.config : {},
                }));
            setSuggestions(mapped);
        } catch (e) {
            console.error('Suggest failed:', e);
            clearSuggestions();
        } finally {
            setLoading(false);
        }
    };

    // Apply a SINGLE suggestion: turn it into a real annotation on the current
    // tab, drop its ghost, then select it and open the Configure sidebar so the
    // user is guided straight into configuring this scaffolding function.
    // Annotation IDs whose span covers a given doc position (overlap group). Used
    // to build the Configure pager when several annotations share one sentence.
    const annotationGroupAt = (pos: number): string[] => {
        if (!editor) return [];
        const tabId = useEditorStore.getState().activeTabId;
        return useAnnotationStore.getState().annotations
            .filter(a => a.tabId === tabId)
            .filter(a => {
                const r = findTextRange(editor.state.doc, a.selectedText);
                return r && pos >= r.from && pos <= r.to;
            })
            .map(a => a.id);
    };

    const applySingleSuggestion = (s: Suggestion) => {
        if (!editor || !activeTabId) return;
        const html = editor.getHTML();
        const titleMatch = html.match(/^<h[1-6][^>]*>(.*?)<\/h[1-6]>/s);
        const itemTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, '') : 'Untitled';
        const range = findTextRange(editor.state.doc, s.selectedText);
        if (!range) return;
        // The model often omits trailing punctuation (period, citation bracket,
        // closing quote) from selectedText. Extend the mark over it so a replace
        // scaffold swallows the punctuation instead of leaving it orphaned.
        let to = range.to;
        const PUNCT = /[.,;:!?)\]}'"’”»]/;
        while (to < editor.state.doc.content.size) {
            const ch = editor.state.doc.textBetween(to, to + 1, undefined, '');
            if (ch && PUNCT.test(ch)) to++;
            else break;
        }
        const annotationId = uuidv4();
        applyAnnotationMark(editor, range.from, to, annotationId, s.functionType);
        useAnnotationStore.getState().addAnnotation({
            id: annotationId,
            tabId: activeTabId,
            functionType: s.functionType,
            selectedText: s.selectedText,
            loadingState: 'idle',
            options: null,
        });
        // Auto-configure from the model's rationale-derived config so the user
        // lands on a pre-filled Configure panel instead of a blank form.
        const configPatch = mapSuggestionConfig(s.functionType, s.config);
        if (Object.keys(configPatch).length) {
            useAnnotationStore.getState().updateAnnotationConfig(annotationId, configPatch);
        }
        pregenerateAnnotation({
            annotationId,
            functionType: s.functionType,
            selectedText: s.selectedText,
            tabId: activeTabId,
            title: itemTitle,
            description: html,
        });
        useSuggestionStore.getState().removeSuggestion(s.id);
        setActiveAnnotationId(annotationId);
        // Let the Configure pager page through every annotation now on this span.
        useAnnotationStore.getState().setOverlapGroup(annotationGroupAt(range.from));
        setActiveSidebarTab('configure');
    };

    // Push suggestions into the ghost-decoration plugin whenever they change.
    useEffect(() => {
        if (!editor || editor.isDestroyed) return;
        const list = suggestions.filter(s => s.tabId === activeTabId);
        editor.view.dispatch(editor.state.tr.setMeta(suggestionKey, list));
    }, [editor, suggestions, activeTabId]);

    // Click a ghost underline → open the interactive apply card. Clicking outside
    // the card (or any other ghost) closes it. No hover/timer behavior, so moving
    // across a multi-scaffold sentence never makes the card flicker or vanish.
    useEffect(() => {
        if (!editor || editor.isDestroyed) return;
        const root = editor.view?.dom as HTMLElement | null;
        if (!root) return;
        const onClick = (e: Event) => {
            const target = e.target as HTMLElement | null;
            const ghost = target?.closest('.suggestion-ghost') as HTMLElement | null;
            if (!ghost) { setHoverSug(null); return; }
            const id = ghost.getAttribute('data-suggestion-id');
            if (!id) { setHoverSug(null); return; }
            const all = useSuggestionStore.getState().suggestions.filter(s => s.tabId === activeTabId);
            // Collect every suggestion overlapping the clicked point so stacked
            // suggestions on one sentence can be paged through, not just the top one.
            const me = e as MouseEvent;
            const coords = editor!.view.posAtCoords({ left: me.clientX, top: me.clientY });
            let list = coords
                ? all.filter(s => {
                    const r = findTextRange(editor!.state.doc, s.selectedText);
                    return r && coords.pos >= r.from && coords.pos <= r.to;
                })
                : [];
            if (list.length === 0) {
                const fallback = all.find(s => s.id === id);
                list = fallback ? [fallback] : [];
            }
            if (list.length === 0) { setHoverSug(null); return; }
            list.sort((a, b) => a.priority - b.priority);
            const rect = ghost.getBoundingClientRect();
            // Provisional: render above the span. A layout effect measures the real
            // card height and flips it below if it would overflow the viewport top.
            setHoverSug({
                anchorTop: rect.top,
                anchorBottom: rect.bottom,
                left: rect.left + rect.width / 2,
                top: rect.top - 8,
                placement: 'top',
                list,
                index: 0,
            });
            e.preventDefault();
            e.stopPropagation();
        };
        // Close when clicking anywhere outside the editor that isn't the card
        // itself (clicks inside the editor are handled by onClick above).
        const onDocMouseDown = (e: MouseEvent) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest('.suggestion-apply-modal') || t?.closest('.suggestion-ghost')) return;
            if (root.contains(t)) return;
            setHoverSug(null);
        };
        root.addEventListener('click', onClick);
        document.addEventListener('mousedown', onDocMouseDown);
        return () => {
            root.removeEventListener('click', onClick);
            document.removeEventListener('mousedown', onDocMouseDown);
        };
    }, [editor, activeTabId]);

    // After the hover card renders, measure it and flip above/below the span based
    // on real height so it never gets clipped by the top (or bottom) of the viewport.
    useLayoutEffect(() => {
        if (!hoverSug || !hoverModalRef.current) return;
        const h = hoverModalRef.current.offsetHeight;
        const GAP = 8;
        const fitsAbove = hoverSug.anchorTop - GAP - h >= GAP;
        const placement: 'top' | 'bottom' = fitsAbove ? 'top' : 'bottom';
        const top = placement === 'top' ? hoverSug.anchorTop - GAP : hoverSug.anchorBottom + GAP;
        if (placement !== hoverSug.placement || Math.abs(top - hoverSug.top) > 1) {
            setHoverSug(prev => (prev ? { ...prev, placement, top } : prev));
        }
    }, [hoverSug?.list.map(s => s.id).join('|'), hoverSug?.index, hoverSug?.anchorTop]);

    // Fix 4: Remove annotation marks using ProseMirror transactions for attribute-precise removal
    useEffect(() => {
        const removeMarksById = (annotationId: string) => {
            if (!editor || editor.isDestroyed) return;
            editor.chain().command(({ tr, state }) => {
                const markType = state.schema.marks.annotation;
                if (!markType) return false;
                state.doc.descendants((node, pos) => {
                    node.marks.forEach(mark => {
                        if (mark.type === markType && mark.attrs.annotationId === annotationId) {
                            tr.removeMark(pos, pos + node.nodeSize, mark);
                        }
                    });
                });
                return true;
            }).run();
        };

        const removeMarksByType = (functionType: string) => {
            if (!editor || editor.isDestroyed) return;
            editor.chain().command(({ tr, state }) => {
                const markType = state.schema.marks.annotation;
                if (!markType) return false;
                state.doc.descendants((node, pos) => {
                    node.marks.forEach(mark => {
                        if (mark.type === markType && mark.attrs.functionType === functionType) {
                            tr.removeMark(pos, pos + node.nodeSize, mark);
                        }
                    });
                });
                return true;
            }).run();
        };

        const handleAnnotationRemove = (e: Event) => {
            const { annotationId } = (e as CustomEvent<{ annotationId: string }>).detail;
            removeMarksById(annotationId);
        };

        const handleRemoveType = (e: Event) => {
            const { tabId, functionType } = (e as CustomEvent<{ tabId: string; functionType: string }>).detail;
            if (tabId !== activeTabId) return;
            removeMarksByType(functionType);
        };

        window.addEventListener('annotation:remove', handleAnnotationRemove);
        window.addEventListener('annotations:remove-type', handleRemoveType);
        return () => {
            window.removeEventListener('annotation:remove', handleAnnotationRemove);
            window.removeEventListener('annotations:remove-type', handleRemoveType);
        };
    }, [editor, activeTabId]);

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

                // Auto-collapse the newly appended scaffold section
                if (customEvent.detail.scaffoldType) {
                    const { doc } = editor.state;
                    let lastScaffoldHeadingPos = -1;
                    doc.forEach((node, offset) => {
                        if (node.type.name === 'heading' && node.attrs.scaffoldType) {
                            lastScaffoldHeadingPos = offset;
                        }
                    });
                    if (lastScaffoldHeadingPos >= 0) {
                        const current = new Set(foldKey.getState(editor.state) ?? []);
                        current.add(lastScaffoldHeadingPos);
                        editor.view.dispatch(editor.state.tr.setMeta(foldKey, current));
                    }
                }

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

        // In-place replacement driven by the annotation pipeline: the scaffold
        // output takes the annotated sentence's place, and the original is kept
        // as a collapsed "superseded" block beneath the output heading.
        const handleReplaceAnnotation = (e: Event) => {
            const customEvent = e as CustomEvent<{ nodeId: string, annotationId: string, content: string, scaffoldType?: string, refsStructured?: RefEntry[] }>;
            if (customEvent.detail.nodeId !== activeTabId || !editor) return;
            const { annotationId } = customEvent.detail;

            const stateBefore = editor.getHTML();

            // 1. Resolve the annotated range from the mark (preferred); fall back
            //    to a verbatim text search if the mark is gone.
            let from = -1, to = -1;
            editor.state.doc.descendants((node, pos) => {
                if (!node.isText) return;
                node.marks.forEach(m => {
                    if (m.type.name === 'annotation' && m.attrs.annotationId === annotationId) {
                        if (from === -1 || pos < from) from = pos;
                        if (pos + node.nodeSize > to) to = pos + node.nodeSize;
                    }
                });
            });
            let located = from !== -1;
            if (!located) {
                const ann = useAnnotationStore.getState().annotations.find(a => a.id === annotationId);
                const r = ann ? findTextRange(editor.state.doc, ann.selectedText) : null;
                if (r) { from = r.from; to = r.to; located = true; }
            }

            const scaffoldId = uuidv4();
            const type = customEvent.detail.scaffoldType || 'replace';
            const mode = SCAFFOLD_MODE[type as FunctionType] ?? 'replace';
            const label = type.charAt(0).toUpperCase() + type.slice(1);
            const body = tagContent(customEvent.detail.content, type, scaffoldId);
            const title = tagContent(`<h3 data-scaffold-type="${type}">${label}</h3>`, type, scaffoldId);

            if (!located) {
                // The span isn't in the doc — e.g. the iterative agent anchored a
                // step (often synthesize) onto composite/generated text we can't
                // locate. Append [title][output] at the end so output isn't lost.
                console.warn('[editor:replace-annotation] span not found, appending', annotationId);
                editor.commands.insertContentAt(editor.state.doc.content.size - 1, title + body);
            } else if (mode === 'replace') {
                // 2. Split the containing paragraph so the annotated sentence(s)
                //    become standalone block(s), then mark those blocks superseded.
                editor.chain().command(({ tr }) => {
                    const $from = tr.doc.resolve(from);
                    const $to = tr.doc.resolve(to);
                    if ($to.parentOffset < $to.parent.content.size) tr.split(to);
                    if ($from.parentOffset > 0) tr.split(from);
                    const a = tr.mapping.map(from, -1);
                    const b = tr.mapping.map(to, 1);
                    const targets: number[] = [];
                    tr.doc.forEach((node, off) => {
                        const cStart = off + 1, cEnd = off + node.nodeSize - 1;
                        if (cStart < b && cEnd > a) targets.push(off);
                    });
                    targets.forEach(off => {
                        const n = tr.doc.nodeAt(off);
                        if (n) tr.setNodeMarkup(off, undefined, { ...n.attrs, superseded: scaffoldId });
                    });
                    return true;
                }).run();

                // 3. Lay out [title] [original (collapsed)] [new output]. Insert
                //    the body after the original first (so the title's insertion
                //    position upstream stays valid), then the title.
                let origStart = -1, origEnd = -1;
                editor.state.doc.forEach((node, off) => {
                    if (node.attrs?.superseded === scaffoldId) {
                        if (origStart === -1) origStart = off;
                        origEnd = off + node.nodeSize;
                    }
                });
                if (origStart === -1) { console.warn('[editor:replace-annotation] no superseded block', annotationId); return; }

                editor.commands.insertContentAt(origEnd, body);
                editor.commands.insertContentAt(origStart, title);

                // 4. Collapse the original by default: fold the title heading.
                let headingPos = -1;
                editor.state.doc.forEach((node, off) => {
                    if (headingPos === -1 && node.type.name === 'heading' && node.attrs.scaffoldId === scaffoldId) headingPos = off;
                });
                if (headingPos >= 0) {
                    const current = new Set(foldKey.getState(editor.state) ?? []);
                    current.add(headingPos);
                    editor.view.dispatch(editor.state.tr.setMeta(foldKey, current));
                }
            } else {
                // Additive: the original sentence stays visible but loses its
                // annotation mark; the [title][annotated-text reference][output]
                // block is appended at the END of the whole document (not inline
                // after the sentence):
                //   <original sentence (unmarked)>   (stays in place)
                //   …rest of document…
                //   TITLE ▸
                //     <annotated text>   (collapsed reference)
                //   <output>
                const annotatedText = (
                    editor.state.doc.textBetween(from, to, '\n').trim() ||
                    useAnnotationStore.getState().annotations.find(a => a.id === annotationId)?.selectedText ||
                    ''
                );

                // Remove the annotation mark from the original sentence (in place).
                editor.chain().command(({ tr, state }) => {
                    const markType = state.schema.marks.annotation;
                    if (!markType) return true;
                    state.doc.descendants((node, pos) => {
                        if (!node.isText) return;
                        node.marks.forEach(m => {
                            if (m.type === markType && m.attrs.annotationId === annotationId) {
                                tr.removeMark(pos, pos + node.nodeSize, m);
                            }
                        });
                    });
                    return true;
                }).run();

                // Build the collapsed reference copy of the annotated text, keeping
                // the annotation mark on it (the original sentence lost the mark, so
                // the highlight now lives on this collapsed copy).
                const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                const refHtml = tagContent(
                    `<p data-superseded="${scaffoldId}"><span data-annotation-id="${annotationId}" data-function-type="${type}">${esc(annotatedText)}</span></p>`,
                    type, scaffoldId,
                );

                // Append [title][reference][output] at the end of the document.
                editor.commands.insertContentAt(editor.state.doc.content.size - 1, title + refHtml + body);

                // Collapse the reference by default: fold the title heading.
                let headingPos = -1;
                editor.state.doc.forEach((node, off) => {
                    if (headingPos === -1 && node.type.name === 'heading' && node.attrs.scaffoldId === scaffoldId) headingPos = off;
                });
                if (headingPos >= 0) {
                    const current = new Set(foldKey.getState(editor.state) ?? []);
                    current.add(headingPos);
                    editor.view.dispatch(editor.state.tr.setMeta(foldKey, current));
                }
            }

            const stateAfter = editor.getHTML();

            if (customEvent.detail.refsStructured && customEvent.detail.refsStructured.length) {
                const merged = mergeReferences(activeTab?.references, customEvent.detail.refsStructured);
                updateTabReferences(activeTabId, merged);
                setActiveReferences(merged);
            }

            updateTabContent(activeTabId, stateAfter);

            addTrajectoryEvent({
                id: uuidv4(),
                timestamp: Date.now(),
                scaffoldType: customEvent.detail.scaffoldType || 'replace',
                level: 'idea',
                stateBefore,
                stateAfter,
                parentId: activeTab!.historyCursor,
                tabId: activeTabId
            });
        };

        window.addEventListener('editor:append', handleAppend);
        window.addEventListener('editor:replace', handleReplace);
        window.addEventListener('editor:replace-annotation', handleReplaceAnnotation);
        window.addEventListener('editor:insert-after', handleInsertAfter);
        window.addEventListener('editor:set-content', handleSetContent);
        window.addEventListener('editor:update-title', handleUpdateTitle);
        return () => {
            window.removeEventListener('editor:append', handleAppend);
            window.removeEventListener('editor:replace', handleReplace);
            window.removeEventListener('editor:replace-annotation', handleReplaceAnnotation);
            window.removeEventListener('editor:insert-after', handleInsertAfter);
            window.removeEventListener('editor:set-content', handleSetContent);
            window.removeEventListener('editor:update-title', handleUpdateTitle);
        };
    }, [editor, activeTabId, activeTab, updateTabContent, addTrajectoryEvent]);

    if (!editor || !activeTab) {
        return <div className="document-editor empty">Loading editor...</div>;
    }

    return (
        <div className={`document-editor-container${trajectoryMarkersVisible ? ' trajectory-mode' : ''}`}>
            {/* Tab Navigation. The tutorial tab is a scaffold-only view, so it's
                hidden entirely in the plain (baseline) condition. */}
            <div className="editor-tabs-bar">
                {(isBaseline ? tabs.filter(t => !t.isTutorial) : tabs).map((tab) => (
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
                        <div className="toolbar-divider" />
                        <button
                            onClick={async () => {
                                // Capture the final idea (current editor body) before export
                                // so the download reflects the participant's end state.
                                logFinalContent(activeTabId, activeTab?.title || '', editor?.getHTML() ?? activeTab?.content ?? '');
                                const count = await downloadLogs(activeTabId);
                                if (count === 0) alert('No log data to download for this tab yet.');
                            }}
                            title="Download log data for this tab"
                        >
                            <Download size={16} /> Logs
                        </button>
                        {!isBaseline && (
                            <>
                                {/* <div className="toolbar-divider" />
                                <button
                                    onClick={() => fetchSuggestions()}
                                    disabled={suggestionsLoading}
                                    title="Suggest scaffolding functions for this document"
                                    className="suggest-btn"
                                >
                                    {suggestionsLoading ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />} Suggest
                                </button> */}
                                {/* <button
                                    onClick={() => {
                                        if (agentRunning) return;
                                        window.dispatchEvent(new CustomEvent('agent-pipeline:start', {
                                            detail: { mode: 'iterative', plannerModel: '' },
                                        }));
                                    }}
                                    disabled={agentRunning}
                                    title="Let an AI agent develop this idea step by step"
                                    className="suggest-btn"
                                >
                                    {agentRunning ? <Loader2 size={16} className="spin" /> : <Bot size={16} />} {agentRunning ? 'Developing…' : 'Auto-develop'}
                                </button> */}
                            </>
                        )}
                    </div>

                    {/* Same pair, same order, same icons as the chat header. */}
                    <div className="session-actions">
                        <button
                            className="session-btn"
                            onClick={() => navigate(isBaseline ? '/chat/plain' : '/chat/scaffold')}
                            title="Switch to the chat interface"
                        >
                            <MessageSquare size={14} /> Chat
                        </button>
                        {!isBaseline && (
                            <button
                                className="session-btn"
                                onClick={openTutorialTab}
                                title="How the scaffolding functions work"
                            >
                                <HelpCircle size={14} /> Tutorial
                            </button>
                        )}
                        <ExampleMenu onSelect={loadExample} />
                        <button
                            className="session-btn session-btn--danger"
                            onClick={handleClearSession}
                            title="Clear this session (editor, annotations, knowledge graph)"
                        >
                            <Trash2 size={14} /> Clear
                        </button>
                    </div>

                </div>

                {/* Suggestion bar */}
                {!isBaseline && tabSuggestions.length > 0 && (
                    <div className="suggestion-bar">
                        <span className="suggestion-bar-label">
                            <Sparkles size={13} /> {tabSuggestions.length} suggestion{tabSuggestions.length === 1 ? '' : 's'} — hover a highlighted span to apply
                        </span>
                        <div className="suggestion-bar-actions">
                            <button
                                onClick={() => fetchSuggestions(tabSuggestions.map(s => s.selectedText))}
                                disabled={suggestionsLoading}
                                title="Get a different set of suggestions"
                            >
                                {suggestionsLoading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Regenerate
                            </button>
                            <button onClick={() => useSuggestionStore.getState().clearSuggestions()} title="Dismiss suggestions">
                                <XIcon size={13} /> Dismiss
                            </button>
                        </div>
                    </div>
                )}

                {/* Editor Canvas */}
                <div className="editor-canvas" style={{ position: 'relative' }}>
                    {!isBaseline && <FloatingAnnotationMenu editor={editor} activeTabId={activeTabId} />}
                    {!isBaseline && <PassageSelectLayer editor={editor} />}
                    <EditorContent editor={editor} className="tiptap-document" />
                </div>

                {hoverSug && (() => {
                    const cur = hoverSug.list[hoverSug.index];
                    if (!cur) return null;
                    const total = hoverSug.list.length;
                    const step = (delta: number) => setHoverSug(prev => prev
                        ? { ...prev, index: (prev.index + delta + prev.list.length) % prev.list.length }
                        : prev);
                    const applyCurrent = () => {
                        applySingleSuggestion(cur);
                        setHoverSug(prev => {
                            if (!prev) return null;
                            const next = prev.list.filter(s => s.id !== cur.id);
                            if (next.length === 0) return null;
                            return { ...prev, list: next, index: Math.min(prev.index, next.length - 1) };
                        });
                    };
                    return (
                        <div
                            ref={hoverModalRef}
                            className={`suggestion-apply-modal placement-${hoverSug.placement}`}
                            style={{ top: hoverSug.top, left: hoverSug.left }}
                        >
                            {total > 1 && (
                                <div className="suggestion-apply-modal-pager">
                                    <button className="suggestion-apply-modal-pager-btn" onClick={() => step(-1)} title="Previous suggestion on this span">
                                        <ChevronLeft size={14} />
                                    </button>
                                    <span className="suggestion-apply-modal-pager-count">{hoverSug.index + 1} of {total} here</span>
                                    <button className="suggestion-apply-modal-pager-btn" onClick={() => step(1)} title="Next suggestion on this span">
                                        <ChevronRight size={14} />
                                    </button>
                                </div>
                            )}
                            <div className="suggestion-apply-modal-head">
                                <span
                                    className="suggestion-apply-modal-dot"
                                    style={{ background: SUGGESTION_COLORS[cur.functionType] }}
                                />
                                <span className="suggestion-apply-modal-fn">{cur.functionType}</span>
                                <span className={`suggestion-apply-modal-priority${cur.priority === 1 ? ' is-top' : ''}`}>
                                    {cur.priority === 1 ? '★ Start here' : `#${cur.priority}`}
                                </span>
                            </div>
                            {cur.rationale && (
                                <p className="suggestion-apply-modal-why">{cur.rationale}</p>
                            )}
                            {cur.expectedOutcome && (
                                <p className="suggestion-apply-modal-outcome">{cur.expectedOutcome}</p>
                            )}
                            <button
                                className="suggestion-apply-modal-btn"
                                onClick={applyCurrent}
                            >
                                <Check size={13} /> Apply
                            </button>
                        </div>
                    );
                })()}

            </>}
        </div>
    );
}
