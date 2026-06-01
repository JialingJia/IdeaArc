import { useState, useRef, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useUiStore } from '../store/useUiStore';
import { useEditorStore } from '../store/useEditorStore';
import { X, Send, Plus, ChevronDown, ChevronRight, Trash2, RefreshCw, Maximize2, Minimize2, Check, Copy, ArrowLeftToLine } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useStore } from '../store/useStore';
import { transformCitations, transformCitationsToMarkdownLinks, mergeReferences, markdownToHtml, stripLegacyRefsBlocks, stripCitationTags, filterCitedReferences, tagContent } from '../utils';
import type { RefEntry } from '../types';

import { IdeaNodeType } from '../types';

import { apiFetch } from '../services/api';


// Renumber [N] entries in a refs string sequentially from 1.
// Safe to call on concatenated multi-batch ref strings.
function renumberRefs(refs: string): string {
    let counter = 0;
    return refs.split('\n').map(line =>
        /^\[\d+\]/.test(line)
            ? line.replace(/^\[\d+\]/, `[${++counter}]`)
            : line
    ).join('\n');
}

// Small helper: show a short-lived graphDelta notification
// ---------------------------------------------------------------------------

export function GlobalModals() {
    const { activeModal, closeModal, chatHistory, addChatMessage } = useUiStore();
    const { nodes, addNode, addEdge, addHistoryLog, updateNodeData } = useStore();
    const location = useLocation();
    const isEditorMode = location.pathname !== '/canvas';

    const [step, setStep] = useState(1);
    const [isLoading, setIsLoading] = useState(false);
    const [genResponse, setGenResponse] = useState<any>(null);
    const [selectedOptionIndex, setSelectedOptionIndex] = useState<number>(0);
    const [expandedElevations, setExpandedElevations] = useState<Set<number>>(new Set([0]));
    const [finalPayload, setFinalPayload] = useState<{ html: string, extraData?: any, paperIds?: string[], refsStructured?: RefEntry[] } | null>(null);

    const [userInput, setUserInput] = useState('');
    const [motivation, setMotivation] = useState(''); // For Elaborate, 2nd friction field
    const [seedInput, setSeedInput] = useState('');   // For Associate / TOTB pre-chat friction
    const [criteriaList, setCriteriaList] = useState<{ name: string, description: string }[]>([
        { name: 'Novelty', description: 'The research idea presents a new and original contribution to the field' },
        { name: 'Feasibility', description: 'The research can be completed with available resources and within a reasonable timeframe' },
        { name: 'Impact', description: 'The research’s potential to make a significant contribution to its domain' }
    ]);
    const [chatInput, setChatInput] = useState('');
    const [searchResults, setSearchResults] = useState<any[]>([]);
    const [searchOffset, setSearchOffset] = useState(0);
    const [isFetchingMore, setIsFetchingMore] = useState(false);
    const [selectedArticles, setSelectedArticles] = useState<string[]>([]);
    const [selectedArticleObjs, setSelectedArticleObjs] = useState<any[]>([]); // full objects for persistent chips
    const [isSelectedExpanded, setIsSelectedExpanded] = useState(true);
    const [selectedConcepts, setSelectedConcepts] = useState<Set<string>>(new Set());
    const [appendExplanations, setAppendExplanations] = useState(true);
    const [customDirection, setCustomDirection] = useState('');
    const [useStructuredFormat, setUseStructuredFormat] = useState(false);
    const [sortBy, setSortBy] = useState<'relevance' | 'citations'>('relevance');
    const setGraphDelta = useUiStore(state => state.setGraphDelta);
    const [chatStarted, setChatStarted] = useState(false); // whether seed step passed
    const [chatError, setChatError] = useState<string | null>(null); // inline SSE error banner
    const [synthesisStep, setSynthesisStep] = useState<null | 'gathering' | 'writing'>(null);
    const [isApplying, setIsApplying] = useState(false);
    const [importUrl, setImportUrl] = useState('');
    const [newDomainInput, setNewDomainInput] = useState('');
    const [genRefs, setGenRefs] = useState('');
    // Structured refs for the currently-displayed suggestions (elevate/distill
    // step 2). Needed so that when the user picks a suggestion and applies it,
    // transformCitations can resolve [PAPER:<id>] trailers to clickable marks.
    const [genRefsStructured, setGenRefsStructured] = useState<RefEntry[]>([]);
    const [isExpanded, setIsExpanded] = useState(false);
    const [isBackendWaiting, setIsBackendWaiting] = useState(false);
    const chatEndRef = useRef<HTMLDivElement>(null);
    const tokenQueueRef = useRef<string[]>([]);
    const streamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isStreamActiveRef = useRef(false);

    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [appliedId, setAppliedId] = useState<string | null>(null);

    const modalType = activeModal.type;
    const node = nodes.find(n => n.id === activeModal.nodeId);
    const activeTab = useEditorStore(state => state.tabs.find(t => t.id === activeModal.nodeId));

    // Derived target info depending on mode
    const itemTitle = isEditorMode ? (activeTab?.title || 'Untitled') : (node?.data.title || '');
    const itemDesc = isEditorMode ? (activeTab?.content || '') : (node?.data.description || '');
    const itemAbstractsContext = isEditorMode ? undefined : node?.data.abstractsContext;

    useEffect(() => {
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatHistory]);

    // Pre-fill Elaborate search
    useEffect(() => {
        if (modalType === 'elaborate' && (isEditorMode ? activeTab : node)) {
            setUserInput(itemTitle || '');
            setSearchResults([]);
            setSelectedArticles([]);
            setSelectedArticleObjs([]);
            setSearchOffset(0);
            setMotivation('');
            setIsSelectedExpanded(true);
        }
        if (modalType === 'associate' || modalType === 'think-outside-the-box' || modalType === 'chatgpt-import') {
            setChatStarted(false);
            setSeedInput('');
            setImportUrl('');
        }
    }, [modalType]);

    // Auto-trigger for Distill, Elevate, Reframe, Associate, and TOTB
    useEffect(() => {
        const isDialogue = modalType === 'associate' || modalType === 'think-outside-the-box';
        if ((['distill', 'elevate', 'reframe'].includes(modalType as string) || isDialogue) && step === 1 && !isLoading && !genResponse && !chatStarted) {
            handleNextStep();
        }
    }, [modalType, step, isLoading, genResponse, chatStarted]);

    // Ensure Elaborate starts on Step 1 (Motivation)
    useEffect(() => {
        if (modalType === 'elaborate' && step !== 1 && !isLoading && !genResponse && selectedArticles.length === 0) {
            setStep(1);
        }
    }, [modalType]);

    if (!modalType) return null;
    if (!isEditorMode && !node && modalType !== 'chatgpt-import') return null;
    if (isEditorMode && !activeTab && modalType !== 'chatgpt-import') return null;

    const selectedText = activeModal.selectedText;

    const handleClose = () => {
        if (chatStarted && chatHistory.length > 0) {
            if (!window.confirm('You have an ongoing dialogue. Close and lose this conversation?')) {
                return;
            }
        }
        setStep(1);
        setUserInput('');
        setMotivation('');
        setSeedInput('');
        setCriteriaList([
            { name: 'Novelty', description: 'The research idea presents a new, original contribution to the field and is likely to modify a paradigm.' },
            { name: 'Feasibility', description: 'The research can be easily implemented and does not violate known constraints.' },
            { name: 'Relevance', description: 'The research applies to the stated problem and will be effective at solving the problem.' },
            { name: 'Specificity', description: 'The research is specific and well-defined' }
        ]);
        setChatInput('');
        setSearchResults([]);
        setSearchOffset(0);
        setIsFetchingMore(false);
        setSelectedArticles([]);
        setSelectedArticleObjs([]);
        setGenResponse(null);
        setGenRefs('');
        setGenRefsStructured([]);
        setSelectedOptionIndex(0);
        setSelectedConcepts(new Set());
        setChatStarted(false);
        setChatError(null);
        setSynthesisStep(null);
        setIsApplying(false);
        setIsSelectedExpanded(true);
        setCustomDirection('');
        setUseStructuredFormat(false);
        setFinalPayload(null);
        setIsExpanded(false);
        closeModal();
        setIsLoading(false);
    };


    const handleChatGPTImport = async () => {
        if (!importUrl) return;
        setIsLoading(true);
        try {
            const res = await apiFetch(`/api/import/chatgpt`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: importUrl })
            });
            const data = await res.json();
            if (data.error) {
                alert(data.error);
                return;
            }
            if (data.graphDelta) setGraphDelta(data.graphDelta);

            if (data.nodes && data.nodes.length > 0) {
                const startX = 500;
                const startY = 100;
                const spacingY = 200;

                data.nodes.forEach((nodeItem: any, index: number) => {
                    const newNode: IdeaNodeType = {
                        id: nodeItem.id,
                        type: 'ideaNode',
                        position: { x: startX, y: startY + (index * spacingY) },
                        data: {
                            title: nodeItem.title,
                            description: nodeItem.description,
                            scaffoldType: nodeItem.scaffoldType,
                            paperIds: nodeItem.paperIds || [],
                            isExpanded: true,
                            backgroundColor: nodeItem.scaffoldType === 'think-outside-the-box' ? '#f3e5f5' : '#ffffff'
                        }
                    };
                    addNode(newNode);

                    if (nodeItem.parentId) {
                        addEdge({
                            id: `e-${nodeItem.parentId}-${nodeItem.id}`,
                            source: nodeItem.parentId,
                            target: nodeItem.id,
                            animated: true
                        });
                    }
                });

                const rootId = data.nodes[0].id;
                addHistoryLog({ type: 'ai', action: 'Imported trajectory from ChatGPT', nodeId: rootId });
            }
            handleClose();
        } catch (error) {
            console.error(error);
            alert("Import failed. Check console or server logs.");
        } finally {
            setIsLoading(false);
        }
    };

    // -----------------------------------------------------------------------
    // Academic search (Elaborate)
    // -----------------------------------------------------------------------
    const handleSearch = async (isLoadMore = false) => {
        if (isLoadMore) setIsFetchingMore(true);
        else {
            setIsLoading(true);
            setSearchResults([]);
            setSearchOffset(0);
        }
        const currentOffset = isLoadMore ? searchOffset + 10 : 0;
        try {
            const res = await apiFetch(`/api/academic-search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: userInput, offset: currentOffset, sort_by: sortBy })
            });
            const data = await res.json();
            const newResults = data.results || [];
            const uniqueResults: any[] = [];
            const seenIds = new Set();
            for (const r of newResults) {
                if (!seenIds.has(r.id)) {
                    seenIds.add(r.id);
                    uniqueResults.push(r);
                }
            }
            if (isLoadMore) {
                setSearchResults(prev => {
                    const existingIds = new Set(prev.map((p: any) => p.id));
                    const newUnique = uniqueResults.filter(r => !existingIds.has(r.id));
                    return [...prev, ...newUnique];
                });
                setSearchOffset(currentOffset);
            } else {
                setSearchResults(uniqueResults);
                setSearchOffset(0);
            }
        } catch (error) {
            console.error('Search Error:', error);
            if (!isLoadMore) setSearchResults([]);
        } finally {
            setIsLoading(false);
            setIsFetchingMore(false);
        }
    };

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
        const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
        if (scrollHeight - scrollTop <= clientHeight + 150 && !isLoading && !isFetchingMore && searchResults.length > 0) {
            handleSearch(true);
        }
    };

    // -----------------------------------------------------------------------
    // Apply content to canvas (text-replace or new node)
    // -----------------------------------------------------------------------
    const applyContent = (newContent: string, extraData?: any, forcedNodeId?: string, refsStructured: RefEntry[] = []) => {
        if (!isEditorMode && !node) return null;
        if (isTextMode) {
            const customEvent = new CustomEvent('editor:replace', {
                detail: { nodeId: activeModal.nodeId, content: newContent, scaffoldType: modalType, refsStructured }
            });
            window.dispatchEvent(customEvent);
            addHistoryLog({ type: 'ai', action: `Applied ${modalType} to text`, nodeId: activeModal.nodeId || '' });
            return null;
        } else {
            const newNodeId = forcedNodeId || uuidv4();
            const plainText = newContent.replace(/<[^>]*>?/gm, '');
            const charCount = plainText.length;
            let width = 200;
            if (charCount > 100) {
                width = Math.min(200 + Math.floor(Math.sqrt(charCount - 100) * 10), 450);
            }
            addNode({
                id: newNodeId,
                type: 'ideaNode',
                position: { x: node?.position.x || 0, y: (node?.position.y || 0) + 150 },
                style: { width, height: 'auto' },
                data: {
                    title: extraData?.title || '',
                    description: newContent,
                    isExpanded: true,
                    isEditing: false,
                    scaffoldType: modalType === 'think-outside-the-box' ? 'think-outside-the-box' : modalType,
                    backgroundColor: modalType === 'critique' ? '#fef9c3' : undefined,
                    references: refsStructured,
                    ...(extraData || {})
                }
            });
            addEdge({
                id: `edge-${activeModal.nodeId}-${newNodeId}`,
                source: activeModal.nodeId || '',
                target: newNodeId,
                label: modalType // Add descriptive label for all core scaffolding functions
            });

            // Link parent idea to new idea in backend Knowledge Graph
            apiFetch(`/api/graph/link-batch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sourceId: activeModal.nodeId,
                    sourceContent: { title: itemTitle, description: itemDesc },
                    targetIds: [newNodeId],
                    edgeType: "spawned_from"
                })
            }).catch(console.error);

            updateNodeData(activeModal.nodeId || '', { isExpanded: true });
            if (refsStructured && refsStructured.length) {
                useUiStore.getState().setActiveReferences(refsStructured);
            }
            addHistoryLog({ type: 'ai', action: `Generated ${modalType} node`, nodeId: newNodeId });
            return newNodeId;
        }
    };

    // -----------------------------------------------------------------------

    const promptIdeaApplication = (outHtml: string, extraData: any, paperIds: string[] = [], refsStructured: RefEntry[] = []) => {
        if (isEditorMode) {
            setFinalPayload({ html: outHtml, extraData, paperIds, refsStructured });
            setStep(3);
        } else {
            const newNodeId = applyContent(outHtml, extraData, undefined, refsStructured);
            if (newNodeId && paperIds.length > 0) {
                apiFetch(`/api/graph/link-batch`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceId: newNodeId,
                        targetIds: paperIds,
                        edgeType: 'cites',
                        sourceContent: { title: extraData?.title, description: outHtml }
                    })
                }).then(r => r.json()).then(d => {
                    if (d.graphDelta) setGraphDelta(d.graphDelta);
                }).catch(console.error);
            }
            handleClose();
        }
    };

    const handleApplyEditor = (action: 'append' | 'replace' | 'new-tab') => {
        if (!finalPayload) return;
        setIsApplying(true);
        const { html, extraData, paperIds, refsStructured } = finalPayload;
        const scaffoldType = modalType || 'unknown';

        if (action === 'new-tab') {
            const newTabId = uuidv4();
            const store = useEditorStore.getState();
            const tabTitle = extraData?.title || 'Generated Document';
            // Tag the generated body blocks with scaffold provenance so the new
            // tab shows trajectory annotations, matching the append/replace paths.
            const scaffoldId = uuidv4();
            const taggedHtml = tagContent(html, scaffoldType, scaffoldId);
            const tabContent = `<h1>${tabTitle}</h1>${taggedHtml}`;
            // Inherit the parent tab's references so citations that existed in the
            // original document remain clickable in the derived tab.
            const parentRefs = activeTab?.references || [];
            const mergedRefs = mergeReferences(parentRefs, refsStructured || []);
            store.addTab({
                id: newTabId,
                title: tabTitle,
                content: tabContent,
                historyCursor: null,
                references: mergedRefs
            });
            store.setActiveTab(newTabId);
            // Publish the new tab's refs to the floating panel immediately so
            // inline citations resolve without waiting for an effect to fire.
            if (mergedRefs.length) {
                useUiStore.getState().setActiveReferences(mergedRefs);
            }

            // Log this as the first event in the new tab's trajectory
            store.addTrajectoryEvent({
                id: uuidv4(),
                timestamp: Date.now(),
                scaffoldType,
                level: 'idea',
                stateBefore: '',
                stateAfter: html,
                parentId: activeTab?.historyCursor || null,
                tabId: newTabId
            });

            // 1. Link parent idea to the new tab in the backend Knowledge Graph
            if (activeModal.nodeId) {
                apiFetch(`/api/graph/link-batch`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceId: activeModal.nodeId,
                        sourceContent: { title: itemTitle, description: itemDesc },
                        targetIds: [newTabId],
                        edgeType: "spawned_from"
                    })
                }).catch(console.error);
            }

            // 2. Link citations to the NEW tab node (NOT the parent)
            if (paperIds && paperIds.length > 0) {
                apiFetch(`/api/graph/link-batch`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceId: newTabId,
                        targetIds: paperIds,
                        edgeType: 'cites',
                        sourceContent: { title: tabTitle, description: html }
                    })
                }).then(r => r.json()).then(d => {
                    if (d.graphDelta) setGraphDelta(d.graphDelta);
                }).catch(console.error);
            }
        } else {
            const eventName = action === 'append' ? 'editor:append' : 'editor:replace';
            // We MUST use window.dispatchEvent to talk to DocumentEditor since it owns the Tiptap instance
            window.dispatchEvent(new CustomEvent(eventName, {
                detail: { nodeId: activeModal.nodeId, content: html, scaffoldType, refsStructured }
            }));

            if (paperIds && paperIds.length > 0 && activeModal.nodeId) {
                apiFetch(`/api/graph/link-batch`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        sourceId: activeModal.nodeId,
                        targetIds: paperIds,
                        edgeType: 'cites',
                        sourceContent: { title: extraData?.title || 'Generated', description: html }
                    })
                }).catch(console.error);
            }
        }

        setIsApplying(false);
        handleClose();
    };

    // -----------------------------------------------------------------------
    // Main "Next Step" handler — calls /api/agent
    // -----------------------------------------------------------------------
    const handleNextStep = async (existingSeeds: string[] = []) => {
        setIsLoading(true);
        try {
            // --- DISTILL / ELEVATE / REVISE ---
            if (isTextMode) {
                const res = await apiFetch(`/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: modalType,
                        selectedText,
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: { nodeId: activeModal.nodeId, userReflections: userInput },
                    })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || `Server error: ${res.status}`);
                if (data.graphDelta) setGraphDelta(data.graphDelta);

                // Immediately link newly discovered papers to the current node
                const extraPaperIds = data.payload?.paperIds || [];
                if (extraPaperIds.length > 0) {
                    apiFetch(`/api/graph/link-batch`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            sourceId: activeModal.nodeId,
                            targetIds: extraPaperIds,
                            edgeType: "cites",
                            sourceContent: { title: itemTitle, description: itemDesc }
                        })
                    }).then(r => r.json()).then(d => {
                        if (d.graphDelta) setGraphDelta(d.graphDelta);
                    }).catch(console.error);
                }

                const incomingRefsStructured: RefEntry[] = data.payload?.refsStructured || [];

                if (modalType === 'distill') {
                    const output = data.payload?.output;
                    if (step === 2) {
                        setGenResponse((prev: any) => {
                            if (!prev || typeof prev !== 'object') return output;
                            const next = { ...prev };
                            for (const [domain, concepts] of Object.entries(output)) {
                                if (Array.isArray(concepts)) {
                                    next[domain] = Array.isArray(next[domain])
                                        ? Array.from(new Set([...next[domain], ...concepts]))
                                        : concepts;
                                }
                            }
                            return next;
                        });
                        setGenRefs(prev => (prev + '\n' + (data.payload?.refs || '')).trim());
                        setGenRefsStructured(prev => mergeReferences(prev, incomingRefsStructured));
                    } else {
                        setGenResponse(output);
                        setGenRefs(data.payload?.refs || '');
                        setGenRefsStructured(incomingRefsStructured);
                    }
                } else {
                    setGenResponse(data.payload?.output);
                    setGenRefs(data.payload?.refs || '');
                    setGenRefsStructured(incomingRefsStructured);
                    setSelectedOptionIndex(0);
                    // Auto-expand the first elevate result
                    if (modalType === 'elevate') setExpandedElevations(new Set([0]));
                }

                // --- REFRAME (stage 1) ---
            } else if (modalType === 'reframe') {
                const res = await apiFetch(`/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'reframe',
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: { newDomains: userInput },
                    })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || `Server error: ${res.status}`);
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                setGenResponse(data.payload?.output);

                // --- ELABORATE ---
            } else if (modalType === 'elaborate') {
                const res = await apiFetch(`/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: useStructuredFormat ? 'elaborate-structured' : 'elaborate',
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: { articleIds: selectedArticles, motivation, selectedText: selectedText || '' },
                        context: {
                            nodeId: activeModal.nodeId,
                            abstractsContext: itemAbstractsContext,
                        }
                    })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || `Server error: ${res.status}`);
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const title = output?.title || 'Elaborated Idea';
                const refsStructured: RefEntry[] = data.payload?.refsStructured || [];

                let builtHtml = `<p>${output?.description || ''}</p>`;
                const sections = [
                    { key: 'problem_statement', heading: 'Problem Statement' },
                    { key: 'related_work', heading: 'Related Work' },
                    { key: 'proposed_solution', heading: 'Proposed Solution' },
                    { key: 'evaluation_plan', heading: 'Evaluation Plan' }
                ];
                sections.forEach(sec => {
                    if (output?.[sec.key]) {
                        builtHtml += `<h3>${sec.heading}</h3><p>${output[sec.key]}</p>`;
                    }
                });
                const allRefsElaborate = mergeReferences(activeTab?.references || [], refsStructured);
                builtHtml = transformCitations(builtHtml, allRefsElaborate);

                const extraData: any = { title };
                if (output?.abstractsContext) extraData.abstractsContext = output.abstractsContext;

                promptIdeaApplication(builtHtml, extraData, selectedArticles, allRefsElaborate);
                setIsLoading(false);
                return;

                // --- CRITIQUE ---
            } else if (modalType === 'critique') {
                const res = await apiFetch(`/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'critique',
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: criteriaList,
                        context: { nodeId: activeModal.nodeId }
                    })
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || `Server error: ${res.status}`);
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
                // Merge parent tab's existing references so [PAPER:id] markers that
                // reference already-known papers also resolve to clickable <cite> tags.
                const allRefs = mergeReferences(activeTab?.references || [], refsStructured);
                let outHtml = '';
                if (Array.isArray(output)) {
                    outHtml += output.map((c: any, index: number) => {
                        const critDef = criteriaList.find(cl => cl.name === c.criterion) || criteriaList[index];
                        const descHtml = critDef?.description ? `<p><em>${critDef.description}</em></p>` : '';
                        return `<h3>${c.criterion || 'Criterion'}</h3>${descHtml}<p>${c.critique}</p>`;
                    }).join('');
                } else {
                    outHtml += `<p>${output?.description || JSON.stringify(output)}</p>`;
                }
                outHtml = transformCitations(outHtml, allRefs);
                const extraData = { title: 'Critique Summary', critiquePayload: { sourceNodeId: activeModal.nodeId, criteria: criteriaList } };
                promptIdeaApplication(outHtml, extraData, data.payload?.paperIds || [], allRefs);

                setIsLoading(false);
                return;
            }

            if (['distill', 'elevate', 'revise', 'reframe'].includes(modalType as string)) {
                setStep(2);
            } else if (modalType === 'associate' || modalType === 'think-outside-the-box') {
                const res = await apiFetch(`/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: `${modalType}-seed`,
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: { existingSeeds },
                        context: { nodeId: activeModal.nodeId }
                    })
                });
                if (!res.ok) {
                    const data = await res.json().catch(() => ({}));
                    throw new Error(data.error || `Server error: ${res.status}`);
                }
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                setGenResponse(data.payload?.output);
                setIsLoading(false);
                return;
            }
        } catch (error: any) {
            console.error('API Error:', error);
            setGenResponse(error.message || "Failed to connect to the AI backend. Is the Flask server running?");
            if (['distill', 'elevate', 'revise', 'reframe'].includes(modalType as string)) {
                setStep(2);
            }
        } finally {
            setIsLoading(false);
        }
    };

    const handleDistillSubOp = async (subOp: string, extra: any = {}) => {
        setIsLoading(true);
        try {
            const res = await apiFetch(`/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'distill',
                    selectedText,
                    nodeContent: { title: itemTitle, description: itemDesc },
                    userInput: {
                        nodeId: activeModal.nodeId,
                        subOperation: subOp,
                        existingDomains: Object.keys(genResponse || {}),
                        ...extra
                    }
                })
            });
            const data = await res.json();
            const output = data.payload?.output;
            if (subOp === 'more_domains') {
                setGenResponse((prev: any) => {
                    const next = { ...prev };
                    for (const [domain, concepts] of Object.entries(output)) {
                        if (!next[domain]) {
                            next[domain] = concepts;
                        }
                    }
                    return next;
                });
                setGenRefs(prev => (prev + '\n' + (data.payload?.refs || '')).trim());
            } else if (subOp === 'more_concepts') {
                const domain = extra.domain;
                setGenResponse((prev: any) => ({
                    ...prev,
                    [domain]: Array.from(new Set([...(prev[domain] || []), ...(output[domain] || [])]))
                }));
            }
        } catch (e) {
            console.error('Distill sub-op error:', e);
        } finally {
            setIsLoading(false);
        }
    };

    const handleElevateSubOp = async (extra: any = {}) => {
        setIsLoading(true);
        try {
            const res = await apiFetch(`/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'elevate',
                    selectedText,
                    nodeContent: { title: itemTitle, description: itemDesc },
                    userInput: {
                        nodeId: activeModal.nodeId,
                        subOperation: 'more',
                        existingElevations: genResponse,
                        ...extra
                    }
                })
            });
            const data = await res.json();
            const output = data.payload?.output;
            if (Array.isArray(output)) {
                setGenResponse((prev: any) => {
                    const prevArr = Array.isArray(prev) ? prev : [];
                    const newItems = [...prevArr, ...output];
                    // Auto-expand the first new item
                    if (modalType === 'elevate') {
                        setExpandedElevations(prev2 => new Set([...prev2, prevArr.length]));
                    }
                    return newItems;
                });
                if (data.payload?.refs) {
                    setGenRefs((prev: string) => (prev + '\n' + data.payload.refs).trim());
                }
                const incomingRefsStructured: RefEntry[] = data.payload?.refsStructured || [];
                if (incomingRefsStructured.length) {
                    setGenRefsStructured(prev => mergeReferences(prev, incomingRefsStructured));
                }
            }
        } catch (e) {
            console.error('Elevate sub-op error:', e);
        } finally {
            setIsLoading(false);
        }
    };

    const handleReframeSubOp = async (extra: any = {}) => {
        setIsLoading(true);
        try {
            const res = await apiFetch(`/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'reframe',
                    nodeContent: { title: itemTitle, description: itemDesc },
                    userInput: {
                        subOperation: 'more',
                        existingReframes: genResponse,
                        ...extra
                    }
                })
            });
            const data = await res.json();
            const output = data.payload?.output;
            if (Array.isArray(output)) {
                setGenResponse((prev: any) => [...(Array.isArray(prev) ? prev : []), ...output]);
                setSelectedOptionIndex((prev: any) => (Array.isArray(prev) ? prev.length : (genResponse?.length || 0)));
            }
        } catch (e) {
            console.error('Reframe sub-op error:', e);
        } finally {
            setIsLoading(false);
        }
    };

    const handleCompleteTextAction = async (mode: 'replace' | 'insert-after') => {
        let resultText = '';
        let finalizeRefsStructured: RefEntry[] = [];
        if (modalType === 'distill') {
            const selectedList = Array.from(selectedConcepts);
            if (selectedList.length === 0) {
                const firstDomain = Object.keys(genResponse || {})[0];
                if (firstDomain && genResponse[firstDomain]?.length > 0) {
                    selectedList.push(genResponse[firstDomain][0]);
                }
            }

            setIsLoading(true);
            try {
                const res = await apiFetch(`/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'distill',
                        selectedText,
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: {
                            subOperation: 'finalize',
                            selectedConcepts: selectedList,
                            appendExplanations,
                            nodeId: activeModal.nodeId
                        }
                    })
                });
                const data = await res.json();

                // If papers were found, link them immediately
                const paperIds = data.payload?.paperIds || [];
                if (paperIds.length > 0 && activeModal.nodeId) {
                    apiFetch(`/api/graph/link-batch`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            sourceId: activeModal.nodeId,
                            targetIds: paperIds,
                            edgeType: "cites",
                            sourceContent: { title: itemTitle, description: itemDesc }
                        })
                    }).then(r => r.json()).then(d => {
                        if (d.graphDelta) setGraphDelta(d.graphDelta);
                    }).catch(console.error);
                }

                if (appendExplanations) {
                    const explanations = data.payload?.output?.explanations || {};
                    finalizeRefsStructured = data.payload?.refsStructured || [];
                    resultText = selectedList.map(term => {
                        const exp = explanations[term];
                        return exp ? `**${term}**: ${exp}` : term;
                    }).join('\n\n');
                } else {
                    resultText = selectedList.join(', ');
                }
            } catch (e) {
                console.error('Finalize fetch failed:', e);
                resultText = selectedList.join(', ');
            } finally {
                setIsLoading(false);
            }
        } else {
            const selectedItem = Array.isArray(genResponse) ? genResponse[selectedOptionIndex] : genResponse;
            // elevate returns {label, theme} objects — insert label as bold heading + theme body
            if (typeof selectedItem === 'object' && selectedItem?.theme) {
                const heading = selectedItem.label ? `**${selectedItem.label}**\n\n` : '';
                resultText = heading + selectedItem.theme;
            } else {
                resultText = typeof selectedItem === 'string' ? selectedItem : JSON.stringify(selectedItem);
            }
            // For elevate/revise, the refs returned with the suggestion list are
            // the same ones the LLM may have cited inline in the chosen string.
            finalizeRefsStructured = genRefsStructured;
        }

        if (resultText) {
            // Write selected concept to Knowledge Graph (elevate only) - distill does it natively in finalize
            if (modalType === 'elevate' && activeModal.nodeId) {
                // Strip citation markers so "Foo (Smith, 2024)[PAPER:xx]" is
                // registered as the concept "Foo", not the full cited string.
                const cleanLabel = resultText
                    .replace(/\s*\([^()\n]{1,200}?\)\s*\[PAPER:[^\]\s]+\]/g, '')
                    .replace(/\s*\[PAPER:[^\]\s]+\]/g, '')
                    .trim();
                if (cleanLabel) {
                    apiFetch(`/api/agent`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            operation: 'register-concept',
                            nodeContent: { title: itemTitle, description: itemDesc },
                            userInput: { nodeId: activeModal.nodeId, conceptLabel: cleanLabel.slice(0, 120) }
                        })
                    }).catch(() => { });
                }
            }

            // Tiptap only accepts HTML — convert markdown output before inserting
            let resultHtml = transformCitations(markdownToHtml(resultText), finalizeRefsStructured);
            resultHtml = stripLegacyRefsBlocks(resultHtml);
            const actuallyCitedRefs = filterCitedReferences(resultHtml, finalizeRefsStructured);

            if (mode === 'replace') {
                applyContent(resultHtml, undefined, undefined, actuallyCitedRefs);
            } else {
                window.dispatchEvent(new CustomEvent('editor:insert-after', {
                    detail: {
                        nodeId: activeModal.nodeId,
                        content: resultHtml,
                        scaffoldType: modalType,
                        refsStructured: actuallyCitedRefs.length ? actuallyCitedRefs : undefined
                    }
                }));
            }
            handleClose();
        }
    };

    const handleCopyChat = async (id: string, text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            setCopiedId(id);
            setTimeout(() => setCopiedId(null), 2000);
        } catch (err) {
            console.error('Failed to copy text: ', err);
        }
    };

    const handleApplyChatToEditor = (id: string, text: string) => {
        if (!activeModal.nodeId) return;

        const msg = chatHistory.find(m => m.id === id);
        const refsStructured = msg?.refsStructured || [];

        let htmlContent = transformCitations(markdownToHtml(text), refsStructured);
        htmlContent = stripLegacyRefsBlocks(htmlContent);
        const actuallyCitedRefs = filterCitedReferences(htmlContent, refsStructured);

        window.dispatchEvent(new CustomEvent('editor:append', {
            detail: {
                nodeId: activeModal.nodeId,
                content: htmlContent,
                scaffoldType: modalType,
                refsStructured: actuallyCitedRefs.length ? actuallyCitedRefs : undefined
            }
        }));

        setAppliedId(id);
        setTimeout(() => setAppliedId(null), 2000);
    };

    // -----------------------------------------------------------------------
    // Confirm selection (step 2)
    // -----------------------------------------------------------------------
    const handleConfirmSetup = async () => {
        if (modalType !== 'reframe') return;
        setIsLoading(true);
        try {
            // Custom input takes precedence over card selection
            const selectedDirection = customDirection.trim()
                ? customDirection.trim()
                : Array.isArray(genResponse)
                    ? genResponse[selectedOptionIndex]
                    : (typeof genResponse === 'string' ? genResponse : JSON.stringify(genResponse));

            const res = await apiFetch(`/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: useStructuredFormat ? 'reframe-structured-finalize' : 'reframe-finalize',
                    nodeContent: { title: itemTitle, description: itemDesc },
                    context: { selectedDirection, nodeId: activeModal.nodeId }
                })
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output;
            const title = output?.title || 'Reframed Idea';
            const refsStructured: RefEntry[] = data.payload?.refsStructured || [];

            const sections = [
                { key: 'problem_statement', heading: 'Problem Statement' },
                { key: 'related_work', heading: 'Related Work' },
                { key: 'proposed_solution', heading: 'Proposed Solution' },
                { key: 'evaluation_plan', heading: 'Evaluation Plan' }
            ];

            const rawHtml = useStructuredFormat
                ? sections.map(s => `<h2>${s.heading}</h2><p>${output?.[s.key] || ''}</p>`).join('')
                : `<p>${output?.description || ''}</p>`;
            const allRefsReframe = mergeReferences(activeTab?.references || [], refsStructured);
            const outHtml = transformCitations(rawHtml, allRefsReframe);

            promptIdeaApplication(outHtml, { title }, data.payload?.paperIds || [], allRefsReframe);
        } catch (error) {
            console.error(error);
        } finally {
            setIsLoading(false);
        }
    };

    // -----------------------------------------------------------------------
    // Chat (Associate / Think OTB)
    // -----------------------------------------------------------------------
    const handleStartChat = () => {
        // Clear any stale backend session for this node before starting fresh
        if (activeModal.nodeId) {
            apiFetch(`/api/agent/session/${activeModal.nodeId}`, { method: 'DELETE' }).catch(() => { });
        }
        setChatStarted(true);
        if (seedInput.trim()) {
            sendChatMessage(seedInput);
        }
    };

    const sendChatMessage = async (messageText: string) => {
        if (!messageText.trim()) return;
        setChatError(null);
        addChatMessage('user', messageText);
        const aiMessageId = uuidv4();
        setIsLoading(true);
        addChatMessage('assistant', '', aiMessageId);

        // Reset and start word-by-word animation interval
        tokenQueueRef.current = [];
        isStreamActiveRef.current = true;
        setIsBackendWaiting(false);
        let displayedText = "";
        if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
        streamIntervalRef.current = setInterval(() => {
            const queue = tokenQueueRef.current;
            if (queue.length === 0) {
                // Queue is empty — show waiting dots if stream is still open
                if (isStreamActiveRef.current) setIsBackendWaiting(true);
                return;
            }
            setIsBackendWaiting(false);
            // Drain up to 3 words per tick for smooth appearance
            const batch = queue.splice(0, 3).join('');
            displayedText += batch;
            useUiStore.getState().updateChatMessage(aiMessageId, displayedText);
        }, 30);

        try {
            const response = await apiFetch(`/api/agent/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: modalType,
                    sessionId: activeModal.nodeId,
                    message: messageText,
                    nodeContent: { title: itemTitle, description: itemDesc }
                })
            });
            if (!response.body) throw new Error("No readable stream");
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let fullText = "";
            // SSE events are delimited by a blank line (\n\n per RFC). Production
            // servers (gunicorn/Cloud Run) can split a single event across multiple
            // reader.read() chunks, so we must buffer partial data across reads.
            let sseBuffer = "";
            const processEvent = (event: string) => {
                // An SSE event may span multiple lines; concatenate all `data:` fields.
                let dataStr = "";
                for (const line of event.split('\n')) {
                    if (line.startsWith('data: ')) dataStr += line.slice(6);
                    else if (line.startsWith('data:')) dataStr += line.slice(5);
                }
                if (!dataStr) return;
                let data: any;
                try { data = JSON.parse(dataStr); } catch { return; }
                if (data.token) {
                    setIsLoading(false);
                    setIsBackendWaiting(false); // new block arrived
                    fullText += data.token;
                    // Split incoming block into words and enqueue for smooth animation
                    const words = data.token.split(/(?<=\s)|(?=\s)/);
                    tokenQueueRef.current.push(...words);
                }
                if (data.done) {
                    if (data.graphDelta) setGraphDelta(data.graphDelta);
                    // Stream finished — stop waiting indicator and flush full text
                    isStreamActiveRef.current = false;
                    setIsBackendWaiting(false);
                    if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
                    useUiStore.getState().updateChatMessage(aiMessageId, fullText, data.refsStructured || []);
                }
                if (data.error) {
                    throw new Error(data.error);
                }
            };
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    // Flush any remaining buffered event on stream close
                    if (sseBuffer.trim()) processEvent(sseBuffer);
                    break;
                }
                sseBuffer += decoder.decode(value, { stream: true });
                // Process every complete event in the buffer; retain the trailing
                // partial event (if any) for the next read.
                let delimIdx: number;
                while ((delimIdx = sseBuffer.indexOf('\n\n')) !== -1) {
                    const event = sseBuffer.slice(0, delimIdx);
                    sseBuffer = sseBuffer.slice(delimIdx + 2);
                    processEvent(event);
                }
            }
        } catch (error) {
            console.error('Chat error:', error);
            isStreamActiveRef.current = false;
            setIsBackendWaiting(false);
            if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
            // If no tokens were received, remove the empty placeholder instead of leaving a broken bubble
            if (!useUiStore.getState().chatHistory.find(m => m.id === aiMessageId)?.content.trim()) {
                useUiStore.getState().removeChatMessage(aiMessageId);
            }
            setChatError('Failed to get a response. Please try again.');
        } finally {
            // Give the queue 500ms to drain fully before stopping the interval
            isStreamActiveRef.current = false;
            setTimeout(() => {
                setIsBackendWaiting(false);
                if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
                streamIntervalRef.current = null;
            }, 600);
            setIsLoading(false);
        }
    };

    const handleSendChatMessage = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!chatInput.trim()) return;
        const messageText = chatInput;
        setChatInput('');
        sendChatMessage(messageText);
    };

    const handleConcludeChat = async () => {
        if (chatHistory.length === 0) { handleClose(); return; }
        setIsLoading(true);
        setSynthesisStep('gathering');
        try {
            // synthesize uses the same /api/agent endpoint (no streaming)
            const synthesizeOp = modalType === 'associate' ? 'associate-synthesize' : 'think-outside-the-box-synthesize';
            const res = await apiFetch(`/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: synthesizeOp,
                    sessionId: activeModal.nodeId,
                    nodeContent: {
                        title: itemTitle,
                        // Strip HTML before sending to synthesis: prevents LLM from echoing raw HTML back
                        description: itemDesc.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
                    }
                })
            });
            setSynthesisStep('writing');
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || `Server error ${res.status}`);
            }
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output;
            if (!output?.description) {
                throw new Error('Synthesis returned empty content. Please try again.');
            }
            const title = output.title || 'Synthesized Idea';
            const refsStructured: RefEntry[] = data.payload?.refsStructured || [];
            const allRefsSynth = mergeReferences(activeTab?.references || [], refsStructured);
            const outHtml = transformCitations(`<p>${output.description}</p>`, allRefsSynth);

            promptIdeaApplication(outHtml, { title }, data.payload?.paperIds || [], allRefsSynth);
        } catch (error: any) {
            console.error(error);
            setChatError(error.message || 'Synthesis failed. Please try again.');
        } finally {
            setIsLoading(false);
            setSynthesisStep(null);
        }
    };

    // -----------------------------------------------------------------------
    // Mode helpers
    // -----------------------------------------------------------------------
    const isTextMode = modalType === 'distill' || modalType === 'elevate' || modalType === 'revise';
    const isChatMode = modalType === 'associate' || modalType === 'think-outside-the-box';

    const SEED_QUESTIONS: Record<string, string> = {
        "associate": "Let's think of potential similar concepts from other domains that this idea could be related to.",
        'think-outside-the-box': "Let's challenge the fundamental principles or assumptions the original idea relies on and think of some transformative ones.",
    };

    let title = 'AI Operation';
    let question = 'Provide your thoughts...';
    let aiSuggestion = 'Mocked AI output based on your input.';
    if (modalType === 'distill') { title = 'Distill Idea'; question = `Suggest sub-dimensional concepts related to "${selectedText}":` }
    else if (modalType === 'elevate') { title = 'Elevate Idea'; question = `Suggest overarching concepts that "${selectedText}" connects to:` }
    else if (modalType === 'reframe') { title = 'Reframe Idea'; question = 'What other domains could this idea apply to?' }
    else if (modalType === 'elaborate') { title = 'Elaborate Idea' }
    else if (modalType === 'critique') { title = 'Critique Idea' }
    else if (modalType === 'chatgpt-import') { title = 'Import ChatGPT Idea Trajectory' }
    else if (modalType === 'associate') { title = 'Associate Ideas' }
    else if (modalType === 'think-outside-the-box') { title = 'Think Outside the Box' }
    else if (modalType === 'revise') { title = 'Revise Text'; question = 'Describe how do you want to revise:' }

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------
    return (
        <div className="modal-overlay">
            {step === 3 && isEditorMode ? (
                <div className="modal-content simple-popup" style={{ width: '450px' }}>
                    <div className="modal-header">
                        <h3 style={{ margin: 0, fontSize: '18px', color: '#0f172a' }}>Apply generated content</h3>
                        <button className="close-btn" onClick={handleClose}><X size={20} /></button>
                    </div>
                    <div className="modal-body" style={{ flexGrow: 1, padding: '24px' }}>
                        <p style={{ marginBottom: '16px', color: '#475569', fontSize: '14px', lineHeight: '1.5' }}>
                            The AI has generated content for: <strong>{finalPayload?.extraData?.title || modalType}</strong>.
                            How would you like to integrate this into your workspace?
                        </p>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            <button
                                className="btn-secondary"
                                style={{ padding: '14px', justifyContent: 'flex-start', background: '#f8fafc', border: '1px solid #e2e8f0', height: 'auto', gap: 0, opacity: isApplying ? 0.6 : 1 }}
                                onClick={() => handleApplyEditor('append')}
                                disabled={isApplying}
                            >
                                <div style={{ textAlign: 'left' }}>
                                    <div style={{ fontWeight: 600, color: '#1e293b' }}>Append to Document</div>
                                    <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px', fontWeight: 400 }}>Add this content to the end of the current active tab.</div>
                                </div>
                            </button>
                            {isTextMode && (
                                <button
                                    className="btn-secondary"
                                    style={{ padding: '14px', justifyContent: 'flex-start', background: '#f8fafc', border: '1px solid #e2e8f0', height: 'auto', gap: 0, opacity: isApplying ? 0.6 : 1 }}
                                    onClick={() => handleApplyEditor('replace')}
                                    disabled={isApplying}
                                >
                                    <div style={{ textAlign: 'left' }}>
                                        <div style={{ fontWeight: 600, color: '#1e293b' }}>Replace Output Content</div>
                                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px', fontWeight: 400 }}>Overwrite the active document (or selection) with this AI generated text.</div>
                                    </div>
                                </button>
                            )}
                            <button
                                className="btn-secondary"
                                style={{ padding: '14px', justifyContent: 'flex-start', background: '#f8fafc', border: '1px solid #e2e8f0', height: 'auto', gap: 0, opacity: isApplying ? 0.6 : 1 }}
                                onClick={() => handleApplyEditor('new-tab')}
                                disabled={isApplying}
                            >
                                <div style={{ textAlign: 'left' }}>
                                    <div style={{ fontWeight: 600, color: '#1e293b' }}>Open in New Tab</div>
                                    <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px', fontWeight: 400 }}>Branch this idea into its own separate document tab workspace.</div>
                                </div>
                            </button>
                        </div>
                    </div>
                </div>
            ) : isChatMode ? (
                <div
                    className="modal-content chat-interface"
                    style={{
                        width: isExpanded ? 800 : 450,
                        transition: 'width 0.3s cubic-bezier(0.4, 0, 0.2, 1)'
                    }}
                >
                    <div className="modal-header">
                        <h3>{title}</h3>
                        <div style={{ display: 'flex', gap: '8px', marginLeft: 'auto', marginRight: '8px' }}>
                            <button
                                onClick={() => setIsExpanded(!isExpanded)}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    background: 'none',
                                    border: '1px solid #e2e8f0',
                                    borderRadius: '6px',
                                    padding: '5px 10px',
                                    fontSize: '12px',
                                    cursor: 'pointer',
                                    color: '#64748b',
                                    transition: 'all 0.2s',
                                    fontWeight: 500
                                }}
                                title={isExpanded ? "Collapse" : "Expand"}
                            >
                                {isExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                                {isExpanded ? "Collapse" : "Expand"}
                            </button>
                        </div>
                        <button className="close-btn" onClick={handleClose}><X size={20} /></button>
                    </div>

                    {/* Seed friction step — shown before chat begins */}
                    {!chatStarted ? (
                        <div className="modal-body" style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', gap: '16px', overflowY: 'auto' }}>
                            <div>
                                <label className="modal-label" style={{ marginBottom: '12px', display: 'block' }}>
                                    {SEED_QUESTIONS[modalType || '']}
                                </label>

                                {isLoading && !genResponse && !seedInput && (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '16px' }}>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                                            <span style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Analyzing options...</span>
                                        </div>
                                        <div className="skeleton-chip" />
                                        <div className="skeleton-chip" style={{ animationDelay: '0.2s' }} />
                                        <div className="skeleton-chip" style={{ animationDelay: '0.4s' }} />
                                    </div>
                                )}

                                {Array.isArray(genResponse) && (
                                    <div style={{ marginBottom: '20px' }}>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                                            <span style={{ fontSize: '11px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Suggested Seeds</span>
                                            <button
                                                onClick={() => {
                                                    const currentSeeds = Array.isArray(genResponse) ? [...genResponse] : [];
                                                    setGenResponse(null);
                                                    handleNextStep(currentSeeds);
                                                }}
                                                className="btn-icon-small"
                                                title="Refresh suggestions"
                                                disabled={isLoading}
                                                style={{ padding: '2px', color: 'var(--primary-color)' }}
                                            >
                                                <RefreshCw size={14} />
                                            </button>
                                        </div>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                            {genResponse.map((seed: string, i: number) => (
                                                <button
                                                    key={i}
                                                    onClick={() => setSeedInput(seed)}
                                                    style={{
                                                        textAlign: 'left',
                                                        padding: '10px 14px',
                                                        background: seedInput === seed ? 'rgba(59, 130, 246, 0.08)' : '#fff',
                                                        border: `1px solid ${seedInput === seed ? 'var(--primary-color)' : '#e2e8f0'}`,
                                                        borderRadius: '8px',
                                                        fontSize: '13px',
                                                        color: seedInput === seed ? '#1e40af' : '#475569',
                                                        cursor: 'pointer',
                                                        transition: 'all 0.2s ease',
                                                        lineHeight: '1.4'
                                                    }}
                                                >
                                                    {seed}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                <textarea
                                    className="modal-textarea"
                                    value={seedInput}
                                    onChange={e => setSeedInput(e.target.value)}
                                    rows={4}
                                    placeholder="Or share your own initial thoughts..."
                                    autoFocus
                                />
                            </div>

                            <div className="modal-actions" style={{ marginTop: 'auto', padding: '16px 0 0 0' }}>
                                <button className="btn-secondary" onClick={handleClose}>Cancel</button>
                                <button className="btn-primary" onClick={handleStartChat} disabled={!seedInput.trim()}>Start Dialogue</button>
                            </div>
                        </div>
                    ) : (
                        <>
                            <div className="chat-history">
                                {chatHistory.length === 0 ? (
                                    <div className="empty-chat-state">
                                        <p>
                                            {modalType === 'associate'
                                                ? 'Ask me about cross-domain connections, analogies, or request papers to ground the discussion.'
                                                : 'Let\'s challenge the assumptions of your idea. Ask me anything or request papers to ground the discussion.'}
                                        </p>
                                    </div>
                                ) : (
                                    chatHistory.map((msg) => (
                                        <div key={msg.id} style={{ display: 'flex', flexDirection: 'column', alignItems: msg.role === 'user' ? 'flex-end' : 'flex-start', marginBottom: '16px' }}>
                                            <div className={`chat-bubble ${msg.role} ${isLoading && msg.role === 'assistant' && !msg.content.trim() ? 'typing-indicator' : ''}`}>
                                                {msg.role === 'user' ? (
                                                    msg.content
                                                ) : (
                                                    <ReactMarkdown
                                                        remarkPlugins={[remarkGfm]}
                                                        components={{
                                                            table: ({ node, ...props }) => (
                                                                <table className="gfm-table chat-table" {...props} />
                                                            ),
                                                            a: ({ node, ...props }) => (
                                                                <a {...props} target="_blank" rel="noopener noreferrer" />
                                                            )
                                                        }}
                                                    >
                                                        {transformCitationsToMarkdownLinks(msg.content, msg.refsStructured || [])}
                                                    </ReactMarkdown>
                                                )}
                                            </div>
                                            {msg.role === 'assistant' && msg.content && (
                                                <div style={{ display: 'flex', gap: '8px', marginTop: '6px', paddingLeft: '4px' }}>
                                                    <button
                                                        onClick={() => handleCopyChat(msg.id, msg.content)}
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
                                                    {isEditorMode && (
                                                        <button
                                                            onClick={() => handleApplyChatToEditor(msg.id, msg.content)}
                                                            style={{
                                                                display: 'flex', alignItems: 'center', gap: '4px',
                                                                background: 'none', border: '1px solid #e2e8f0',
                                                                borderRadius: '4px', padding: '4px 8px',
                                                                fontSize: '11px', color: '#64748b', cursor: 'pointer',
                                                                transition: 'all 0.2s', backgroundColor: appliedId === msg.id ? '#f0fdf4' : 'transparent',
                                                                borderColor: appliedId === msg.id ? '#bbf7d0' : '#e2e8f0'
                                                            }}
                                                            title="Append to editor"
                                                        >
                                                            {appliedId === msg.id ? <Check size={12} color="#16a34a" /> : <ArrowLeftToLine size={12} />}
                                                            {appliedId === msg.id ? 'Applied' : 'Apply to Editor'}
                                                        </button>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    ))
                                )}
                                {/* Inter-block loading: stream open but queue drained */}
                                {isBackendWaiting && (
                                    <div className="chat-message-row assistant" style={{ marginBottom: 0 }}>
                                        <div className="chat-bubble assistant typing-indicator">
                                            <div className="typing-dot" />
                                            <div className="typing-dot" />
                                            <div className="typing-dot" />
                                        </div>
                                    </div>
                                )}
                                <div ref={chatEndRef} />
                            </div>

                            <div className="chat-input-area">
                                {chatError && (
                                    <div style={{ padding: '8px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '6px', color: '#dc2626', fontSize: '13px', marginBottom: '8px' }}>
                                        {chatError}
                                    </div>
                                )}
                                <form onSubmit={handleSendChatMessage} className="chat-form">
                                    <input
                                        type="text"
                                        value={chatInput}
                                        onChange={(e) => setChatInput(e.target.value)}
                                        placeholder="Type your message..."
                                        className="chat-input"
                                        autoFocus
                                    />
                                    <button type="submit" className="chat-send-btn" disabled={!chatInput.trim() || isLoading}>
                                        <Send size={16} />
                                    </button>
                                </form>
                                <button className="btn-primary conclude-btn" onClick={handleConcludeChat} disabled={isLoading}>
                                    {synthesisStep === 'gathering' ? 'Gathering papers...' : synthesisStep === 'writing' ? 'Synthesizing...' : 'Conclude Dialogue & Save to Idea'}
                                </button>
                            </div>
                        </>
                    )}
                </div>
            ) : (
                <div className="modal-content simple-popup">
                    <div className="modal-header">
                        <h3>{title}</h3>
                        <button className="close-btn" onClick={handleClose}><X size={20} /></button>
                    </div>

                    {/*  ---------- ELABORATE ---------- */}
                    {modalType === 'elaborate' ? (
                        step === 1 ? (
                            <>
                                <div className="modal-body" style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                                    {/* Motivation field (1st friction) */}
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                                        <div>
                                            <label className="modal-label" style={{ marginBottom: '8px', display: 'block' }}>
                                                Motivation: How does your idea stand out?
                                            </label>
                                            <textarea
                                                className="modal-textarea"
                                                value={motivation}
                                                onChange={e => setMotivation(e.target.value)}
                                                rows={5}
                                                autoFocus
                                                placeholder="e.g. Unlike prior work, my idea addresses X by doing Y..."
                                            />
                                        </div>

                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                                            <div style={{ fontSize: '13px', color: '#64748b' }}>
                                                Selected Context: <strong>{selectedArticles.length} paper(s)</strong>
                                                <button
                                                    onClick={() => setStep(2)}
                                                    style={{ marginLeft: '12px', background: 'none', border: 'none', color: 'var(--primary-color)', fontSize: '13px', fontWeight: 600, cursor: 'pointer', padding: 0 }}
                                                >
                                                    {selectedArticles.length > 0 ? 'Edit papers' : 'Add academic context'}
                                                </button>
                                            </div>
                                        </div>

                                    </div>
                                </div>
                                <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0 }}>
                                    <label className="checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#64748b', cursor: 'pointer', margin: 0 }}>
                                        <input
                                            type="checkbox"
                                            checked={useStructuredFormat}
                                            onChange={e => setUseStructuredFormat(e.target.checked)}
                                            style={{ width: '14px', height: '14px' }}
                                        />
                                        Use structured idea template
                                    </label>
                                    <div style={{ flexGrow: 1 }} />
                                    <button className="btn-primary" onClick={() => handleNextStep()} disabled={isLoading}>
                                        {isLoading ? <><span className="btn-spinner" />Generating…</> : `Elaborate Idea`}
                                    </button>
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="modal-body" style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                                    {/* Paper search (Sub-step) */}
                                    <div style={{ paddingBottom: '12px', borderBottom: '1px solid #e2e8f0', marginBottom: '12px' }}>
                                        <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
                                            <input
                                                type="text"
                                                value={userInput}
                                                onChange={e => setUserInput(e.target.value)}
                                                className="modal-textarea"
                                                style={{ flexGrow: 1, minHeight: '40px', padding: '8px' }}
                                                placeholder="Enter keywords to search for related papers"
                                            />
                                            <button className="btn-secondary" onClick={() => handleSearch(false)} disabled={isLoading}>Search</button>
                                        </div>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                            <div style={{ display: 'flex', background: '#f1f5f9', borderRadius: '6px', padding: '2px' }}>
                                                <button
                                                    onClick={() => { setSortBy('relevance'); handleSearch(false); }}
                                                    style={{
                                                        padding: '4px 10px', fontSize: '11px', fontWeight: 600, border: 'none', borderRadius: '4px', cursor: 'pointer',
                                                        background: sortBy === 'relevance' ? 'white' : 'transparent',
                                                        color: sortBy === 'relevance' ? 'var(--primary-color)' : '#64748b',
                                                        boxShadow: sortBy === 'relevance' ? '0 1px 2px rgba(0,0,0,0.05)' : 'none'
                                                    }}
                                                >
                                                    Relevance
                                                </button>
                                                <button
                                                    onClick={() => { setSortBy('citations'); handleSearch(false); }}
                                                    style={{
                                                        padding: '4px 10px', fontSize: '11px', fontWeight: 600, border: 'none', borderRadius: '4px', cursor: 'pointer',
                                                        background: sortBy === 'citations' ? 'white' : 'transparent',
                                                        color: sortBy === 'citations' ? 'var(--primary-color)' : '#64748b',
                                                        boxShadow: sortBy === 'citations' ? '0 1px 2px rgba(0,0,0,0.05)' : 'none'
                                                    }}
                                                >
                                                    Citations
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                    {(() => {
                                        const selectedIds = new Set(selectedArticles);
                                        const pinnedItems = selectedArticleObjs;
                                        const restItems = searchResults.filter((r: any) => !selectedIds.has(r.id));

                                        if (pinnedItems.length === 0 && restItems.length === 0 && searchResults.length === 0) {
                                            return (
                                                <div className="search-results-list" style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                                    <p style={{ fontSize: '12px', color: '#64748b' }}>Search to find relevant literature.</p>
                                                </div>
                                            );
                                        }

                                        return (
                                            <>
                                                {/* Sticky Selected Section */}
                                                {pinnedItems.length > 0 && (
                                                    <div style={{ marginBottom: '6px', flexShrink: 0 }}>
                                                        <div
                                                            onClick={() => setIsSelectedExpanded(!isSelectedExpanded)}
                                                            style={{
                                                                display: 'flex',
                                                                alignItems: 'center',
                                                                gap: '0px',
                                                                cursor: 'pointer',
                                                                padding: '6px 8px',
                                                                background: 'rgba(59, 130, 246, 0.08)',
                                                                borderRadius: '6px',
                                                                userSelect: 'none'
                                                            }}
                                                        >
                                                            {isSelectedExpanded ? <ChevronDown size={14} color="var(--primary-color)" /> : <ChevronRight size={14} color="var(--primary-color)" />}
                                                            <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--primary-color)', textTransform: 'uppercase', letterSpacing: '0.6px' }}>
                                                                Selected ({pinnedItems.length})
                                                            </span>
                                                        </div>
                                                        {isSelectedExpanded && (
                                                            <div style={{
                                                                display: 'flex',
                                                                flexDirection: 'column',
                                                                gap: '8px',
                                                                marginTop: '8px',
                                                                maxHeight: '25vh',
                                                                overflowY: 'auto',
                                                                paddingBottom: '8px',
                                                                borderBottom: '1px solid #e2e8f0'
                                                            }}>
                                                                {pinnedItems.map((paper: any) => (
                                                                    <label key={paper.id} style={{ display: 'flex', gap: '8px', padding: '8px', background: 'rgba(59, 130, 246, 0.05)', borderRadius: '8px', cursor: 'pointer', border: '1px solid var(--primary-color)' }}>
                                                                        <input
                                                                            type="checkbox"
                                                                            checked={true}
                                                                            onChange={() => {
                                                                                setSelectedArticles(prev => prev.filter(id => id !== paper.id));
                                                                                setSelectedArticleObjs(prev => prev.filter((o: any) => o.id !== paper.id));
                                                                            }}
                                                                            style={{ marginTop: '4px', flexShrink: 0 }}
                                                                        />
                                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
                                                                            {paper.url ? (
                                                                                <a href={paper.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} style={{ fontSize: '13px', fontWeight: 600, color: '#2563eb', textDecoration: 'none' }}>
                                                                                    {paper.title}
                                                                                </a>
                                                                            ) : (
                                                                                <span style={{ fontSize: '13px', fontWeight: 600, color: '#334155' }}>{paper.title}</span>
                                                                            )}
                                                                            <span style={{ fontSize: '11px', color: '#64748b' }}>
                                                                                {paper.authors?.slice(0, 2).join(', ')}{paper.authors?.length > 2 ? ' et al.' : ''} • {paper.year} • {paper.venue}
                                                                                {paper.cited_by_count !== undefined && ` • ${paper.cited_by_count.toLocaleString()} citations`}
                                                                            </span>
                                                                            <span style={{ fontSize: '11px', color: '#475569', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{paper.abstract}</span>
                                                                        </div>
                                                                    </label>
                                                                ))}
                                                            </div>
                                                        )}
                                                    </div>
                                                )}

                                                {/* Scrollable Search Results */}
                                                <div
                                                    className="search-results-list"
                                                    onScroll={handleScroll}
                                                    style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, overflowY: 'auto', paddingRight: '4px' }}
                                                >
                                                    {restItems.map((paper: any) => (
                                                        <label key={paper.id} style={{ display: 'flex', gap: '8px', padding: '8px', background: 'rgba(0,0,0,0.02)', borderRadius: '8px', cursor: 'pointer', border: '1px solid transparent' }}>
                                                            <input
                                                                type="checkbox"
                                                                checked={false}
                                                                onChange={(e) => {
                                                                    if (e.target.checked) {
                                                                        setSelectedArticles(prev => prev.includes(paper.id) ? prev : [...prev, paper.id]);
                                                                        setSelectedArticleObjs(prev => prev.some((p: any) => p.id === paper.id) ? prev : [...prev, paper]);
                                                                    }
                                                                }}
                                                                style={{ marginTop: '4px', flexShrink: 0 }}
                                                            />
                                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
                                                                {paper.url ? (
                                                                    <a href={paper.url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} style={{ fontSize: '12px', fontWeight: 500, color: '#2563eb', textDecoration: 'none' }}>
                                                                        {paper.title}
                                                                    </a>
                                                                ) : (
                                                                    <span style={{ fontSize: '13px', fontWeight: 400, color: '#334155' }}>{paper.title}</span>
                                                                )}
                                                                <span style={{ fontSize: '11px', color: '#64748b' }}>
                                                                    {paper.authors?.slice(0, 2).join(', ')}{paper.authors?.length > 2 ? ' et al.' : ''} • {paper.year} • {paper.venue}
                                                                    {paper.cited_by_count !== undefined && ` • ${paper.cited_by_count.toLocaleString()} citations`}
                                                                </span>
                                                                <span style={{ fontSize: '11px', color: '#475569', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{paper.abstract}</span>
                                                            </div>
                                                        </label>
                                                    ))}
                                                    {isFetchingMore && (
                                                        <div style={{ padding: '10px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>Loading more papers...</div>
                                                    )}
                                                </div>
                                            </>
                                        );
                                    })()}
                                </div>
                                <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0 }}>
                                    <button className="btn-primary" onClick={() => setStep(1)} style={{ width: '100%' }}>
                                        Confirm Selection & Back to Motivation
                                    </button>
                                </div>
                            </>
                        )

                    ) : modalType === 'chatgpt-import' ? (
                        <div className="modal-body" style={{ flexGrow: 1, padding: '24px' }}>
                            <div className="import-container" style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                                <div style={{ background: '#f0f9ff', padding: '16px', borderRadius: '12px', border: '1px solid #bae6fd' }}>
                                    <p style={{ margin: 0, fontSize: '14px', color: '#0369a1', lineHeight: '1.5' }}>
                                        Paste a public ChatGPT shared link here. We will analyze the conversation,
                                        extract the core idea evolution, and plot it as a trajectory of nodes
                                        complete with academic references.
                                    </p>
                                </div>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                    <label className="modal-label">ChatGPT Shared Link URL:</label>
                                    <input
                                        type="text"
                                        className="modal-textarea"
                                        style={{ minHeight: '45px', padding: '12px' }}
                                        value={importUrl}
                                        onChange={e => setImportUrl(e.target.value)}
                                        placeholder="https://chatgpt.com/share/..."
                                        disabled={isLoading}
                                    />
                                </div>
                                {isLoading && (
                                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px', padding: '20px 0' }}>
                                        <div className="btn-spinner" style={{ width: '30px', height: '30px', borderWidth: '3px' }} />
                                        <p style={{ margin: 0, fontSize: '14px', color: '#64748b' }}>Scraping conversation and extracting trajectory...</p>
                                    </div>
                                )}
                            </div>
                            {!isLoading && (
                                <div className="modal-actions" style={{ padding: '24px 0 0 0', borderTop: 'none', justifyContent: 'flex-end' }}>
                                    <button className="btn-secondary" onClick={handleClose}>Cancel</button>
                                    <button className="btn-primary" onClick={handleChatGPTImport} disabled={!importUrl.trim()}>
                                        Import Trajectory
                                    </button>
                                </div>
                            )}
                        </div>
                    ) : step === 1 ? (
                        <>
                            <div className="modal-body" style={{ flexGrow: 1, overflowY: 'auto' }}>
                                {isLoading ? (
                                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '0px', color: '#64748b' }}>
                                        <div className="btn-spinner" style={{ width: '40px', height: '40px', borderWidth: '3px', borderColor: '#cbd5e1', borderTopColor: '#3b82f6' }} />
                                        <p style={{ margin: 0, fontSize: '15px' }}>
                                            {modalType === 'distill'
                                                ? `Decomposing: "${selectedText && selectedText.length > 60 ? selectedText.slice(0, 60) + '...' : selectedText}"`
                                                : modalType === 'elevate'
                                                    ? `Elevating: "${selectedText && selectedText.length > 60 ? selectedText.slice(0, 60) + '...' : selectedText}"`
                                                    : modalType === 'reframe'
                                                        ? `Reframing: "${itemTitle && itemTitle.length > 40 ? itemTitle.slice(0, 40) + '...' : itemTitle}"`
                                                        : 'Analyzing context and generating options...'}
                                        </p>
                                    </div>
                                ) : modalType === 'critique' ? (
                                    <>
                                        <div style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            marginBottom: '0px',
                                            position: 'sticky',
                                            top: '-24px',
                                            backgroundColor: '#fff',
                                            zIndex: 20,
                                            padding: '24px 0 12px 0',
                                            marginTop: '-24px',
                                        }}>
                                            <label className="modal-label" style={{ marginBottom: 0 }}>Define Critique Criteria:</label>
                                            <button
                                                className="btn-icon-small"
                                                onClick={() => setCriteriaList([...criteriaList, { name: '', description: '' }])}
                                                title="Add Criterion"
                                                style={{ padding: '4px' }}
                                            >
                                                <Plus size={16} />
                                            </button>
                                        </div>
                                        <div className="criteria-list" style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingRight: '4px', paddingBottom: '20px' }}>
                                            {criteriaList.map((crit, idx) => (
                                                <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: '5px', padding: '12px', background: 'rgba(0,0,0,0.04)', borderRadius: '8px', border: '1px solid #e2e8f0', position: 'relative' }}>
                                                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                                        <input
                                                            type="text"
                                                            placeholder="Criterion Name (e.g. Novelty)"
                                                            value={crit.name}
                                                            onChange={e => {
                                                                const newList = [...criteriaList];
                                                                newList[idx].name = e.target.value;
                                                                setCriteriaList(newList);
                                                            }}
                                                            className="modal-textarea"
                                                            style={{ minHeight: '30px', padding: '6px 10px', flexGrow: 1 }}
                                                        />
                                                        {criteriaList.length > 1 && (
                                                            <button
                                                                className="btn-icon-small"
                                                                style={{ color: '#ef4444', padding: '4px' }}
                                                                onClick={() => setCriteriaList(criteriaList.filter((_, i) => i !== idx))}
                                                                title="Delete Criterion"
                                                            >
                                                                <Trash2 size={14} />
                                                            </button>
                                                        )}
                                                    </div>
                                                    <textarea
                                                        placeholder="Description (e.g. Does this idea offer a new perspective?)"
                                                        value={crit.description}
                                                        onChange={e => {
                                                            const newList = [...criteriaList];
                                                            newList[idx].description = e.target.value;
                                                            setCriteriaList(newList);
                                                        }}
                                                        className="modal-textarea"
                                                        rows={2}
                                                        style={{ padding: '6px 10px' }}
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                    </>
                                ) : (modalType !== 'distill' && modalType !== 'elevate' && modalType !== 'reframe') ? (
                                    <>
                                        <label className="modal-label">{question}</label>
                                        <textarea
                                            value={userInput}
                                            onChange={(e) => setUserInput(e.target.value)}
                                            className="modal-textarea"
                                            placeholder="Type your answers here..."
                                            rows={4}
                                            autoFocus
                                        />
                                    </>
                                ) : null}
                            </div>
                            {!isLoading && (
                                <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0 }}>
                                    <button className="btn-secondary" onClick={handleClose}>Cancel</button>
                                    {(modalType !== 'distill' && modalType !== 'elevate' && modalType !== 'reframe') && (
                                        <button className="btn-primary" onClick={() => handleNextStep()} disabled={modalType === 'critique' && !criteriaList[0].name}>
                                            Enter to Confirm
                                        </button>
                                    )}
                                </div>
                            )}
                        </>
                    ) : (() => {
                        const isArrayResponse = Array.isArray(genResponse);
                        let aiSuggestionText = '';
                        if (modalType === 'distill' && genResponse && typeof genResponse === 'object' && !Array.isArray(genResponse)) {
                            // distill show multi-select list
                        } else if (isArrayResponse && genResponse.length > 0) {
                            const sel = genResponse[selectedOptionIndex];
                            // elevate items may be {label, theme} objects
                            aiSuggestionText = typeof sel === 'object' && sel?.theme ? sel.theme : (sel || '');
                        }
                        else if (typeof genResponse === 'string') aiSuggestionText = genResponse;
                        else if (genResponse) aiSuggestionText = `Title: ${genResponse.title || ''}\n\n${genResponse.description || ''}`;
                        else aiSuggestionText = aiSuggestion;

                        return (
                            <>
                                {/* Scrollable suggestions area */}
                                <div className="modal-body" style={{ flex: 1, overflowY: 'auto', paddingBottom: 0 }}>
                                    {modalType === 'distill' && genResponse && typeof genResponse === 'object' && !Array.isArray(genResponse) ? (
                                        <div className="distill-grouped-results">
                                            <div style={{ display: 'flex', gap: '8px', alignSelf: 'stretch', paddingBottom: '12px' }}>
                                                <input
                                                    type="text"
                                                    className="modal-textarea"
                                                    style={{ minHeight: '36px', padding: '6px 12px', flexGrow: 1 }}
                                                    placeholder="Suggest a new domain..."
                                                    value={newDomainInput}
                                                    onChange={e => setNewDomainInput(e.target.value)}
                                                    onKeyDown={e => {
                                                        if (e.key === 'Enter' && newDomainInput.trim()) {
                                                            handleDistillSubOp('more_domains', { newDomains: newDomainInput });
                                                            setNewDomainInput('');
                                                        }
                                                    }}
                                                    disabled={isLoading}
                                                />
                                                <button
                                                    className="btn-secondary"
                                                    style={{ padding: '6px 12px', minHeight: '36px', height: '36px', alignSelf: 'flex-start' }}
                                                    onClick={() => {
                                                        handleDistillSubOp('more_domains', { newDomains: newDomainInput });
                                                        setNewDomainInput('');
                                                    }}
                                                    disabled={isLoading || !newDomainInput.trim()}
                                                >
                                                    Add
                                                </button>
                                            </div>
                                            {Object.entries(genResponse).map(([domain, concepts]) => {
                                                const domainSelected = (concepts as string[]).filter(c => selectedConcepts.has(c)).length;
                                                return (
                                                    <div key={domain} className="distill-domain-group">
                                                        <div className="distill-domain-header">
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                                                <h4 className="distill-domain-title">{domain}</h4>
                                                                {domainSelected > 0 && (
                                                                    <span style={{
                                                                        fontSize: '10px', fontWeight: 700,
                                                                        background: 'var(--primary-color)', color: 'white',
                                                                        borderRadius: '10px', padding: '1px 7px', lineHeight: '16px'
                                                                    }}>{domainSelected}</span>
                                                                )}
                                                            </div>
                                                            <button
                                                                className="btn-icon-small"
                                                                onClick={() => handleDistillSubOp('more_concepts', { domain, existingConcepts: genResponse[domain] || [] })}
                                                                disabled={isLoading}
                                                                title="Add more concepts"
                                                                style={{ padding: '2px 6px', background: 'transparent', fontSize: '11px', color: '#94a3b8', borderRadius: '4px', border: '1px solid #e2e8f0' }}
                                                            >
                                                                +
                                                            </button>
                                                        </div>
                                                        <div className="suggestion-tabs tags-layout" style={{ gap: '6px' }}>
                                                            {(concepts as string[]).map((opt, cIdx) => {
                                                                const uniqueId = `${domain}-${cIdx}`;
                                                                const isActive = selectedConcepts.has(opt);
                                                                return (
                                                                    <div key={uniqueId} className="tag-tooltip-wrapper">
                                                                        <button
                                                                            className={`distill-concept-chip ${isActive ? 'active' : ''}`}
                                                                            onClick={() => {
                                                                                const next = new Set(selectedConcepts);
                                                                                if (next.has(opt)) next.delete(opt);
                                                                                else next.add(opt);
                                                                                setSelectedConcepts(next);
                                                                            }}
                                                                        >
                                                                            {isActive && <span style={{ marginRight: '4px', fontSize: '10px' }}>✓</span>}
                                                                            <span className="distill-chip-text">{opt}</span>
                                                                        </button>
                                                                        <span className="tag-tooltip-text">{opt}</span>
                                                                    </div>
                                                                );
                                                            })}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : isArrayResponse && (
                                        <div className="selection-group">
                                            {(modalType === 'elevate' || modalType === 'reframe') && (
                                                <div style={{ display: 'flex', gap: '8px', alignSelf: 'stretch', marginTop: '0px' }}>
                                                    <input
                                                        type="text"
                                                        className="modal-textarea"
                                                        style={{ minHeight: '36px', padding: '6px 12px', flexGrow: 1 }}
                                                        placeholder={`Suggest a new ${modalType === 'elevate' ? 'elevation' : 'reframe'} direction...`}
                                                        value={newDomainInput}
                                                        onChange={e => setNewDomainInput(e.target.value)}
                                                        onKeyDown={e => {
                                                            if (e.key === 'Enter' && newDomainInput.trim()) {
                                                                if (modalType === 'elevate') handleElevateSubOp(); // Standard elevate sub-op handles "more"
                                                                else handleReframeSubOp({ newDomains: newDomainInput });
                                                                setNewDomainInput('');
                                                            }
                                                        }}
                                                        disabled={isLoading}
                                                    />
                                                    <button
                                                        className="btn-secondary"
                                                        style={{ padding: '6px 12px', minHeight: '36px', height: '36px', alignSelf: 'flex-start' }}
                                                        onClick={() => {
                                                            if (modalType === 'elevate') handleElevateSubOp();
                                                            else handleReframeSubOp({ newDomains: newDomainInput });
                                                            setNewDomainInput('');
                                                        }}
                                                        disabled={isLoading || !newDomainInput.trim()}
                                                    >
                                                        Add
                                                    </button>
                                                </div>
                                            )}
                                            {genResponse.map((opt: any, idx: number) => {
                                                const isActive = selectedOptionIndex === idx;

                                                if (modalType === 'elevate' || modalType === 'reframe') {
                                                    // elevate items are {label, theme} objects; reframe are plain strings
                                                    const themeText: string = typeof opt === 'object' && opt?.theme ? opt.theme : (opt ?? '');
                                                    const labelText: string | null = typeof opt === 'object' && opt?.label ? opt.label : null;
                                                    // Strip [PAPER:id] markers from display only; genResponse keeps
                                                    // the full text so transformCitations can resolve them on apply.
                                                    const displayOpt = stripCitationTags(themeText);

                                                    if (modalType === 'elevate' && labelText) {
                                                        const isExpanded = expandedElevations.has(idx);
                                                        const toggleExpand = () => {
                                                            setExpandedElevations(prev => {
                                                                const next = new Set(prev);
                                                                if (next.has(idx)) next.delete(idx);
                                                                else next.add(idx);
                                                                return next;
                                                            });
                                                        };
                                                        return (
                                                            <div key={idx} className={`elevate-accordion ${isActive ? 'selected' : ''}`}>
                                                                {/* Clickable header = label */}
                                                                <button
                                                                    className="elevate-accordion-header"
                                                                    onClick={() => {
                                                                        toggleExpand();
                                                                        setSelectedOptionIndex(idx);
                                                                    }}
                                                                >
                                                                    <span className="elevate-accordion-label">{labelText}</span>
                                                                    <span className={`elevate-accordion-chevron ${isExpanded ? 'open' : ''}`}>
                                                                        <ChevronDown size={14} />
                                                                    </span>
                                                                </button>
                                                                {/* Expandable theme body */}
                                                                {isExpanded && (
                                                                    <div
                                                                        className="elevate-accordion-body"
                                                                        onClick={() => setSelectedOptionIndex(idx)}
                                                                    >
                                                                        {isActive ? (
                                                                            <textarea
                                                                                className="elevate-accordion-textarea"
                                                                                value={displayOpt}
                                                                                onChange={(e) => {
                                                                                    const newArray = [...genResponse];
                                                                                    newArray[idx] = typeof opt === 'object'
                                                                                        ? { ...opt, theme: e.target.value }
                                                                                        : e.target.value;
                                                                                    setGenResponse(newArray);
                                                                                }}
                                                                                rows={Math.max(2, Math.ceil(displayOpt.length / 50))}
                                                                                autoFocus
                                                                            />
                                                                        ) : (
                                                                            displayOpt
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    }

                                                    // Reframe: plain card (no accordion)
                                                    return (
                                                        <div key={idx}>
                                                            {labelText && (
                                                                <span className="elevate-label-chip">{labelText}</span>
                                                            )}
                                                            <div
                                                                className={`selection-item ${isActive ? 'active' : ''}`}
                                                                onClick={() => {
                                                                    if (!isActive) setSelectedOptionIndex(idx);
                                                                }}
                                                            >
                                                                {isActive ? (
                                                                    <textarea
                                                                        className="selection-edit-area"
                                                                        value={displayOpt}
                                                                        onChange={(e) => {
                                                                            const newArray = [...genResponse];
                                                                            newArray[idx] = typeof opt === 'object'
                                                                                ? { ...opt, theme: e.target.value }
                                                                                : e.target.value;
                                                                            setGenResponse(newArray);
                                                                        }}
                                                                        rows={Math.max(2, Math.ceil(displayOpt.length / 50))}
                                                                        autoFocus
                                                                    />
                                                                ) : (
                                                                    displayOpt
                                                                )}
                                                            </div>
                                                        </div>
                                                    );
                                                }

                                                return null;
                                            })}
                                            {(modalType === 'elevate' || modalType === 'reframe') && (
                                                <button
                                                    className="btn-secondary"
                                                    style={{ marginTop: '12px', width: '100%', justifyContent: 'center' }}
                                                    onClick={() => modalType === 'elevate' ? handleElevateSubOp() : handleReframeSubOp()}
                                                    disabled={isLoading}
                                                >
                                                    {isLoading ? <><span className="btn-spinner" /> Generating...</> : `+ Generate more ${modalType === 'elevate' ? 'suggestions' : 'directions'}`}
                                                </button>
                                            )}
                                        </div>
                                    )}

                                    {!isArrayResponse && modalType !== 'distill' && (
                                        <textarea
                                            className="modal-textarea auto-filled"
                                            value={aiSuggestionText}
                                            onChange={(e) => setGenResponse(e.target.value)}
                                            rows={8}
                                        />
                                    )}

                                    {/* Literature sources — inside scroll area so it's always reachable */}
                                    {modalType === 'elevate' && genRefsStructured.length > 0 && (
                                        <details className="modal-refs-section" style={{ fontSize: '12px', color: '#64748b' }}>
                                            <summary style={{ cursor: 'pointer', userSelect: 'none', padding: '6px 0', fontWeight: 500 }}>
                                                Sources ({genRefsStructured.length} paper{genRefsStructured.length !== 1 ? 's' : ''})
                                            </summary>
                                            <div className="modal-refs-body" style={{ marginTop: '6px', paddingLeft: '8px', borderLeft: '2px solid #e2e8f0', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                                {genRefsStructured.map((ref, i) => {
                                                    const authors = ref.authors || [];
                                                    let authorStr = '';
                                                    if (authors.length === 1) authorStr = authors[0];
                                                    else if (authors.length === 2) authorStr = `${authors[0]} & ${authors[1]}`;
                                                    else if (authors.length > 2) authorStr = `${authors[0]} et al.`;
                                                    const yearStr = ref.year ? ` (${ref.year})` : '';
                                                    return (
                                                        <div key={ref.paperId || i} style={{ lineHeight: '1.5' }}>
                                                            <span style={{ fontWeight: 500, color: '#374151' }}>[{i + 1}]</span>
                                                            {authorStr && <span style={{ color: '#374151' }}> {authorStr}</span>}
                                                            {yearStr && <span style={{ color: '#6b7280' }}>{yearStr}.</span>}
                                                            {' '}
                                                            {ref.url
                                                                ? <a href={ref.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--primary-color)', textDecoration: 'underline', wordBreak: 'break-word' }}>{ref.title}</a>
                                                                : <span style={{ wordBreak: 'break-word' }}>{ref.title}</span>
                                                            }
                                                            {ref.venue && <span style={{ color: '#9ca3af' }}> — {ref.venue}</span>}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </details>
                                    )}
                                    {modalType === 'distill' && genRefs && (
                                        <details className="modal-refs-section" style={{ fontSize: '12px', color: '#64748b' }}>
                                            <summary style={{ cursor: 'pointer', userSelect: 'none', padding: '6px 0', fontWeight: 500 }}>
                                                Sources ({genRefs.split('\n').filter(l => l.match(/^\[\d+\]/)).length} papers)
                                            </summary>
                                            <div className="modal-refs-body" style={{ marginTop: '6px', paddingLeft: '8px', borderLeft: '2px solid #e2e8f0', lineHeight: '1.7', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '11px' }}>
                                                {renumberRefs(genRefs)}
                                            </div>
                                        </details>
                                    )}
                                </div>

                                {/* Fixed bottom actions — choice based bar */}
                                <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0, flexShrink: 0 }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                                        {modalType === 'distill' && (
                                            <label className="checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#64748b', cursor: 'pointer', margin: 0 }}>
                                                <input
                                                    type="checkbox"
                                                    checked={appendExplanations}
                                                    onChange={e => setAppendExplanations(e.target.checked)}
                                                />
                                                Append explanations
                                            </label>
                                        )}
                                        {modalType === 'reframe' && (
                                            <label className="checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#64748b', cursor: 'pointer', margin: 0 }}>
                                                <input
                                                    type="checkbox"
                                                    checked={useStructuredFormat}
                                                    onChange={e => setUseStructuredFormat(e.target.checked)}
                                                />
                                                Use structured idea template
                                            </label>
                                        )}
                                        {(modalType !== 'distill' && modalType !== 'elevate' && modalType !== 'reframe') && (
                                            <button className="btn-secondary" onClick={() => setStep(1)} disabled={isLoading}>Back</button>
                                        )}
                                    </div>
                                    <div style={{ flexGrow: 1 }} />
                                    {isTextMode ? (
                                        <div style={{ display: 'flex', gap: '8px' }}>
                                            <button className="btn-secondary" onClick={() => handleCompleteTextAction('insert-after')} disabled={isLoading || (modalType === 'distill' && selectedConcepts.size === 0)}>
                                                Insert below
                                            </button>
                                            <button className="btn-primary" onClick={() => handleCompleteTextAction('replace')} disabled={isLoading || (modalType === 'distill' && selectedConcepts.size === 0)}>
                                                {isLoading ? <><span className="btn-spinner" />Processing…</> : 'Replace'}
                                            </button>
                                        </div>
                                    ) : (
                                        <button className="btn-primary" onClick={handleConfirmSetup} disabled={isLoading}>
                                            {isLoading ? <><span className="btn-spinner" />Processing…</> : 'Enter to Confirm'}
                                        </button>
                                    )}
                                </div>
                            </>
                        );
                    })()}
                </div>
            )}
        </div>
    );
}
