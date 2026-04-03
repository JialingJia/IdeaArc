import { useState, useRef, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useUiStore } from '../store/useUiStore';
import { useEditorStore } from '../store/useEditorStore';
import { X, Send, Plus, ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import ReactMarkdown from 'react-markdown';
import { useStore } from '../store/useStore';
import { buildRefsHtml } from '../utils';
import { IdeaNodeType } from '../types';

const API = 'http://localhost:5001';


// Small helper: show a short-lived graphDelta notification
// ---------------------------------------------------------------------------

export function GlobalModals() {
    const { activeModal, closeModal, chatHistory, addChatMessage, removeChatMessage } = useUiStore();
    const { nodes, addNode, addEdge, addHistoryLog, updateNodeData } = useStore();
    const location = useLocation();
    const isEditorMode = location.pathname !== '/canvas';

    const [step, setStep] = useState(1);
    const [isLoading, setIsLoading] = useState(false);
    const [genResponse, setGenResponse] = useState<any>(null);
    const [selectedOptionIndex, setSelectedOptionIndex] = useState<number>(0);
    const [finalPayload, setFinalPayload] = useState<{ html: string, extraData?: any, paperIds?: string[] } | null>(null);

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
    const setGraphDelta = useUiStore(state => state.setGraphDelta);
    const [chatStarted, setChatStarted] = useState(false); // whether seed step passed
    const [chatError, setChatError] = useState<string | null>(null); // inline SSE error banner
    const [synthesisStep, setSynthesisStep] = useState<null | 'gathering' | 'writing'>(null);
    const [isApplying, setIsApplying] = useState(false);
    const [importUrl, setImportUrl] = useState('');
    const [selectedConcept, setSelectedConcept] = useState('');
    const chatEndRef = useRef<HTMLDivElement>(null);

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

    if (!modalType) return null;
    if (!isEditorMode && !node && modalType !== 'chatgpt-import') return null;
    if (isEditorMode && !activeTab && modalType !== 'chatgpt-import') return null;

    const selectedText = activeModal.selectedText;

    const handleClose = () => {
        if (chatStarted && chatHistory.length > 2) {
            if (!window.confirm('You have an ongoing dialogue. Close and lose this conversation?')) {
                return;
            }
        }
        setStep(1);
        setUserInput('');
        setMotivation('');
        setSeedInput('');
        setCriteriaList([
            { name: 'Novelty', description: 'The research idea presents a new and original contribution to the field' },
            { name: 'Feasibility', description: 'The research can be completed with available resources and within a reasonable timeframe' },
            { name: 'Impact', description: 'The research’s potential to make a significant contribution to its domain' }
        ]);
        setChatInput('');
        setSearchResults([]);
        setSearchOffset(0);
        setIsFetchingMore(false);
        setSelectedArticles([]);
        setSelectedArticleObjs([]);
        setGenResponse(null);
        setSelectedOptionIndex(0);
        setChatStarted(false);
        setChatError(null);
        setSynthesisStep(null);
        setIsApplying(false);
        setIsSelectedExpanded(true);
        setFinalPayload(null);
        closeModal();
    };


    const handleChatGPTImport = async () => {
        if (!importUrl) return;
        setIsLoading(true);
        try {
            const res = await fetch(`${API}/api/import/chatgpt`, {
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
            const res = await fetch(`${API}/api/academic-search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: userInput, offset: currentOffset })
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
    const applyContent = (newContent: string, extraData?: any, forcedNodeId?: string) => {
        if (!isEditorMode && !node) return null;
        if (isTextMode) {
            const customEvent = new CustomEvent('editor:replace', {
                detail: { nodeId: activeModal.nodeId, content: newContent, scaffoldType: modalType }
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
            fetch(`${API}/api/graph/link-batch`, {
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
            addHistoryLog({ type: 'ai', action: `Generated ${modalType} node`, nodeId: newNodeId });
            return newNodeId;
        }
    };

    // -----------------------------------------------------------------------

    const promptIdeaApplication = (outHtml: string, extraData: any, paperIds: string[] = []) => {
        if (isEditorMode) {
            setFinalPayload({ html: outHtml, extraData, paperIds });
            setStep(3);
        } else {
            const newNodeId = applyContent(outHtml, extraData);
            if (newNodeId && paperIds.length > 0) {
                fetch(`${API}/api/graph/link-batch`, {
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
        const { html, extraData, paperIds } = finalPayload;
        const scaffoldType = modalType || 'unknown';

        if (action === 'new-tab') {
            const newTabId = uuidv4();
            const store = useEditorStore.getState();
            const tabTitle = extraData?.title || 'Generated Document';
            const tabContent = `<h1>${tabTitle}</h1>${html}`;
            store.addTab({
                id: newTabId,
                title: tabTitle,
                content: tabContent,
                historyCursor: null
            });
            store.setActiveTab(newTabId);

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
                fetch(`${API}/api/graph/link-batch`, {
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
                fetch(`${API}/api/graph/link-batch`, {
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
                detail: { nodeId: activeModal.nodeId, content: html, scaffoldType }
            }));

            if (paperIds && paperIds.length > 0 && activeModal.nodeId) {
                fetch(`${API}/api/graph/link-batch`, {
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
    const handleNextStep = async () => {
        setIsLoading(true);
        try {
            // --- DISTILL / ELEVATE / REVISE ---
            if (isTextMode) {
                const res = await fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: modalType,
                        selectedText,
                        userInput: { nodeId: activeModal.nodeId, userReflections: userInput },
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);

                // Immediately link newly discovered papers to the current node
                const extraPaperIds = data.payload?.paperIds || [];
                if (extraPaperIds.length > 0) {
                    fetch(`${API}/api/graph/link-batch`, {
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

                if (modalType === 'revise') {
                    const resultText = data.payload?.output;
                    if (resultText) {
                        applyContent(resultText.strip ? resultText.strip('"').strip("'") : resultText);
                        handleClose();
                        return;
                    }
                }

                if (modalType === 'distill') {
                    const output = data.payload?.output;
                    // output is { domain: [concepts] }
                    if (step === 2) {
                        // Merging logic for iterative updates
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
                    } else {
                        setGenResponse(output);
                    }
                } else {
                    setGenResponse(data.payload?.output);
                    setSelectedOptionIndex(0);
                }

                // --- REFRAME (stage 1) ---
            } else if (modalType === 'reframe') {
                const res = await fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'reframe',
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: { newDomains: userInput },
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                setGenResponse(data.payload?.output);

                // --- ELABORATE ---
            } else if (modalType === 'elaborate') {
                const res = await fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'elaborate',
                        nodeContent: { title: itemTitle, description: itemDesc },
                        userInput: { articleIds: selectedArticles, motivation },
                        context: {
                            nodeId: activeModal.nodeId,
                            abstractsContext: itemAbstractsContext,
                        }
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const title = output?.title || 'Elaborated Idea';
                const refsHtml = buildRefsHtml(data.payload?.refs || '');
                const outHtml = `<p>${output?.description || ''}</p>${refsHtml}`;
                const extraData: any = { title };
                if (output?.abstractsContext) extraData.abstractsContext = output.abstractsContext;

                promptIdeaApplication(outHtml, extraData, selectedArticles);
                setIsLoading(false);
                return;

                // --- CRITIQUE ---
            } else if (modalType === 'critique') {
                const res = await fetch(`${API}/api/agent`, {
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
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const references: string = data.payload?.refs || '';
                let outHtml = `<h1>Critique Summary</h1>`;
                if (Array.isArray(output)) {
                    outHtml += output.map((c: any, index: number) => {
                        const critDef = criteriaList.find(cl => cl.name === c.criterion) || criteriaList[index];
                        const descHtml = critDef?.description ? `<p><em>${critDef.description}</em></p>` : '';
                        return `<h3>${c.criterion || 'Criterion'}</h3>${descHtml}<p>${c.critique}</p>`;
                    }).join('');
                } else {
                    outHtml += `<p>${output?.description || JSON.stringify(output)}</p>`;
                }
                outHtml += buildRefsHtml(references);
                const extraData = { critiquePayload: { sourceNodeId: activeModal.nodeId, criteria: criteriaList } };
                promptIdeaApplication(outHtml, extraData, data.payload?.paperIds || []);

                setIsLoading(false);
                return;
            }

            if (['distill', 'elevate', 'reframe'].includes(modalType as string)) {
                setStep(2);
            }
        } catch (error) {
            console.error('API Error:', error);
            setGenResponse("Failed to connect to the AI backend. Is the Flask server running?");
            if (['distill', 'elevate', 'revise', 'reframe'].includes(modalType as string)) {
                setStep(2);
            }
        } finally {
            setIsLoading(false);
        }
    };

    // -----------------------------------------------------------------------
    // Confirm selection (step 2)
    // -----------------------------------------------------------------------
    const handleConfirmSetup = async () => {
        if (modalType === 'reframe') {
            setIsLoading(true);
            try {
                const selectedDirection = Array.isArray(genResponse)
                    ? genResponse[selectedOptionIndex]
                    : (typeof genResponse === 'string' ? genResponse : JSON.stringify(genResponse));
                const res = await fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'reframe-finalize',
                        nodeContent: { title: itemTitle, description: itemDesc },
                        context: { selectedDirection, nodeId: activeModal.nodeId }
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const title = output?.title || 'Reframed Idea';
                const refsHtml = buildRefsHtml(data.payload?.refs || '');
                const outHtml = `<p>${output?.description || ''}</p>${refsHtml}`;
                promptIdeaApplication(outHtml, { title }, data.payload?.paperIds || []);
            } catch (error) {
                console.error(error);
            } finally {
                setIsLoading(false);
            }
        } else if (isTextMode) {
            let resultText = '';
            if (modalType === 'distill') {
                if (selectedConcept) {
                    resultText = selectedConcept;
                } else {
                    // Fallback: pick first concept of first domain if nothing selected
                    if (genResponse && typeof genResponse === 'object' && !Array.isArray(genResponse)) {
                        const firstDomain = Object.keys(genResponse)[0];
                        if (firstDomain && genResponse[firstDomain]?.length > 0) {
                            resultText = genResponse[firstDomain][0];
                        }
                    }
                }
            }

            if (!resultText) {
                resultText = Array.isArray(genResponse)
                    ? genResponse[selectedOptionIndex]
                    : (typeof genResponse === 'string' ? genResponse : JSON.stringify(genResponse));
            }
            applyContent(resultText);

            // Write selected concept to Knowledge Graph (distill / elevate only)
            if ((modalType === 'distill' || modalType === 'elevate') && resultText && activeModal.nodeId) {
                // Fire-and-forget — don't block the user
                fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'register-concept',
                        userInput: { nodeId: activeModal.nodeId, conceptLabel: resultText.slice(0, 120) }
                    })
                }).catch(() => {/* ignore errors */ });
            }

            handleClose();
        } else {
            const outHtml = `<p>${genResponse?.description || ''}</p>`;
            applyContent(outHtml, { title: genResponse?.title || 'AI Idea' });
            handleClose();
        }
    };

    // -----------------------------------------------------------------------
    // Chat (Associate / Think OTB)
    // -----------------------------------------------------------------------
    const handleStartChat = () => {
        // Clear any stale backend session for this node before starting fresh
        if (activeModal.nodeId) {
            fetch(`${API}/api/agent/session/${activeModal.nodeId}`, { method: 'DELETE' }).catch(() => {});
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
        try {
            const response = await fetch(`${API}/api/agent/stream`, {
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
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = decoder.decode(value, { stream: true });
                for (const line of chunk.split('\n')) {
                    if (line.startsWith('data: ')) {
                        try {
                            const data = JSON.parse(line.slice(6));
                            if (data.token) {
                                setIsLoading(false);
                                fullText += data.token;
                                useUiStore.getState().updateChatMessage(aiMessageId, fullText);
                            }
                            if (data.done && data.graphDelta) {
                                setGraphDelta(data.graphDelta);
                            }
                            if (data.error) {
                                throw new Error(data.error);
                            }
                        } catch { /* ignore partial parse */ }
                    }
                }
            }
        } catch (error) {
            console.error('Chat error:', error);
            // If no tokens were received, remove the empty placeholder instead of leaving a broken bubble
            if (!useUiStore.getState().chatHistory.find(m => m.id === aiMessageId)?.content.trim()) {
                useUiStore.getState().removeChatMessage(aiMessageId);
            }
            setChatError('Failed to get a response. Please try again.');
        } finally {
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
            const res = await fetch(`${API}/api/agent`, {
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
            const refsHtml = buildRefsHtml(data.payload?.refs || '');
            const outHtml = `<p>${output.description}</p>${refsHtml}`;

            promptIdeaApplication(outHtml, { title }, data.payload?.paperIds || []);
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

    // -----------------------------------------------------------------------
    // Distill Iterative Helpers
    // -----------------------------------------------------------------------
    const handleDistillSubOp = async (subOp: 'more_domains' | 'more_concepts', extraParams: any = {}) => {
        setIsLoading(true);
        try {
            const body = {
                operation: 'distill',
                selectedText,
                nodeContent: { title: itemTitle, description: itemDesc },
                userInput: {
                    nodeId: activeModal.nodeId,
                    subOperation: subOp,
                    ...extraParams
                },
            };
            if (subOp === 'more_domains') {
                body.userInput.existingDomains = Object.keys(genResponse || {});
            }

            const res = await fetch(`${API}/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);

            const output = data.payload?.output;
            setGenResponse((prev: any) => {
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
        } catch (error) {
            console.error(error);
        } finally {
            setIsLoading(false);
        }
    };

    const SEED_QUESTIONS: Record<string, string> = {
        associate: "Specify potential similar concepts or domains from other fields that this idea might connect to:",
        'think-outside-the-box': "What fundamental principles or assumptions does this idea rely on?",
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
    else if (modalType === 'associate') { title = 'Associate Ideas (Dialogue)' }
    else if (modalType === 'think-outside-the-box') { title = 'Think Outside the Box (Dialogue)' }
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
                <div className="modal-content chat-interface">
                    <div className="modal-header">
                        <h3>{title}</h3>
                        <button className="close-btn" onClick={handleClose}><X size={20} /></button>
                    </div>

                    {/* Seed friction step — shown before chat begins */}
                    {!chatStarted ? (
                        <div className="modal-body" style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            <label className="modal-label">{SEED_QUESTIONS[modalType || '']}</label>
                            <textarea
                                className="modal-textarea"
                                value={seedInput}
                                onChange={e => setSeedInput(e.target.value)}
                                rows={3}
                                placeholder="Share your initial thoughts..."
                                autoFocus
                            />
                            <div className="modal-actions">
                                <button className="btn-secondary" onClick={handleClose}>Cancel</button>
                                <button className="btn-primary" onClick={handleStartChat}>Start Dialogue</button>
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
                                        <div key={msg.id} className={`chat-message-row ${msg.role}`}>
                                            <div className={`chat-bubble ${msg.role} ${isLoading && msg.role === 'assistant' && !msg.content.trim() ? 'typing-indicator' : ''}`}>
                                                {isLoading && msg.role === 'assistant' && !msg.content.trim() ? (
                                                    <>
                                                        <div className="typing-dot"></div>
                                                        <div className="typing-dot"></div>
                                                        <div className="typing-dot"></div>
                                                    </>
                                                ) : (
                                                    <ReactMarkdown
                                                        components={{
                                                            a: ({ node, ...props }) => (
                                                                <a {...props} target="_blank" rel="noopener noreferrer" />
                                                            )
                                                        }}
                                                    >
                                                        {msg.content}
                                                    </ReactMarkdown>
                                                )}
                                            </div>
                                        </div>
                                    ))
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
                                    {/* Paper search */}
                                    <div style={{ paddingBottom: '0px' }}>
                                        <div style={{ display: 'flex', gap: '8px' }}>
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
                                                                maxHeight: '30vh',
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
                                                                            <span style={{ fontSize: '11px', color: '#64748b' }}>{paper.authors?.slice(0, 2).join(', ')}{paper.authors?.length > 2 ? ' et al.' : ''} • {paper.year} • {paper.venue}</span>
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
                                                                <span style={{ fontSize: '11px', color: '#64748b' }}>{paper.authors?.slice(0, 2).join(', ')}{paper.authors?.length > 2 ? ' et al.' : ''} • {paper.year} • {paper.venue}</span>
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
                                    <button className="btn-secondary" onClick={handleClose} disabled={isLoading}>Cancel</button>
                                    <button className="btn-primary" onClick={() => setStep(2)} disabled={isLoading || selectedArticles.length === 0}>
                                        Next
                                    </button>
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="modal-body" style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                                    {/* Motivation field (2nd friction) */}
                                    <div>
                                        <label className="modal-label" style={{ marginBottom: '6px', display: 'block' }}>
                                            Motivation: why does your idea stand out?
                                        </label>
                                        <textarea
                                            className="modal-textarea"
                                            value={motivation}
                                            onChange={e => setMotivation(e.target.value)}
                                            rows={4}
                                            autoFocus
                                            placeholder="e.g. Unlike prior work, my idea addresses X by doing Y..."
                                        />
                                        <p style={{ fontSize: '13px', color: '#64748b', marginTop: '12px' }}>
                                            Selected Context: {selectedArticles.length} paper(s)
                                        </p>
                                    </div>
                                </div>
                                <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0 }}>
                                    <button className="btn-secondary" onClick={() => setStep(1)} disabled={isLoading}>Back</button>
                                    <button className="btn-primary" onClick={handleNextStep} disabled={isLoading}>
                                        {isLoading ? <><span className="btn-spinner" />Generating…</> : `Elaborate with Papers`}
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
                                {modalType === 'critique' ? (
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
                                            borderBottom: '1px solid #e2e8f0'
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
                                ) : (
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
                                )}
                            </div>
                            <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0 }}>
                                <button className="btn-secondary" onClick={handleClose} disabled={isLoading}>Cancel</button>
                                <button className="btn-primary" onClick={handleNextStep} disabled={isLoading || (modalType === 'critique' && !criteriaList[0].name)}>
                                    {isLoading ? <><span className="btn-spinner" />Processing…</> : 'Enter to Confirm'}
                                </button>
                            </div>
                        </>
                    ) : (() => {
                        const isArrayResponse = Array.isArray(genResponse);
                        let aiSuggestionText = '';
                        if (modalType === 'distill' && genResponse && typeof genResponse === 'object' && !Array.isArray(genResponse)) {
                            aiSuggestionText = selectedConcept;
                        } else if (isArrayResponse && genResponse.length > 0) {
                            aiSuggestionText = genResponse[selectedOptionIndex] || '';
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
                                            {Object.entries(genResponse).map(([domain, concepts]) => (
                                                <div key={domain} className="distill-domain-group">
                                                    <div className="distill-domain-header">
                                                        <h4 className="distill-domain-title">{domain}</h4>
                                                        <button
                                                            className="btn-icon-small"
                                                            onClick={() => handleDistillSubOp('more_concepts', { domain })}
                                                            disabled={isLoading}
                                                            title="Add more concepts"
                                                            style={{ padding: '2px', background: 'transparent' }}
                                                        >
                                                            <Plus size={12} color="#94a3b8" />
                                                        </button>
                                                    </div>
                                                    <div className="suggestion-tabs tags-layout" style={{ gap: '6px' }}>
                                                        {(concepts as string[]).map((opt, cIdx) => {
                                                            const uniqueId = `${domain}-${cIdx}`;
                                                            const isActive = aiSuggestionText === opt;
                                                            return (
                                                                <div key={uniqueId} className="tag-tooltip-wrapper">
                                                                    <button
                                                                        className={`suggestion-tab tag ${isActive ? 'active' : ''}`}
                                                                        style={{ fontSize: '12px', padding: '4px 10px' }}
                                                                        onClick={() => setSelectedConcept(opt)}
                                                                    >
                                                                        {opt}
                                                                    </button>
                                                                    <span className="tag-tooltip-text">{opt}</span>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            ))}
                                            <button
                                                className="btn-text"
                                                style={{ alignSelf: 'center', fontSize: '12px', color: '#3b82f6', background: 'transparent', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
                                                onClick={() => handleDistillSubOp('more_domains')}
                                                disabled={isLoading}
                                            >
                                                <Plus size={14} /> Add More Domains
                                            </button>
                                        </div>
                                    ) : isArrayResponse && (
                                        <div className={modalType === 'elevate' || modalType === 'reframe' ? "selection-group" : `suggestion-tabs ${modalType === 'distill' ? 'tags-layout' : ''}`}>
                                            {genResponse.map((opt: string, idx: number) => {
                                                const isActive = (modalType === 'elevate' || modalType === 'reframe')
                                                    ? selectedOptionIndex === idx
                                                    : selectedOptionIndex === idx;

                                                if (modalType === 'elevate' || modalType === 'reframe') {
                                                    return (
                                                        <div
                                                            key={idx}
                                                            className={`selection-item ${isActive ? 'active' : ''}`}
                                                            onClick={() => {
                                                                if (!isActive) setSelectedOptionIndex(idx);
                                                            }}
                                                        >
                                                            {isActive ? (
                                                                <textarea
                                                                    className="selection-edit-area"
                                                                    value={opt}
                                                                    onChange={(e) => {
                                                                        const newArray = [...genResponse];
                                                                        newArray[idx] = e.target.value;
                                                                        setGenResponse(newArray);
                                                                    }}
                                                                    rows={Math.max(2, Math.ceil(opt.length / 50))}
                                                                    autoFocus
                                                                />
                                                            ) : (
                                                                opt
                                                            )}
                                                        </div>
                                                    );
                                                }

                                                return (
                                                    <div key={idx} className="tag-tooltip-wrapper">
                                                        <button
                                                            className={`suggestion-tab ${modalType === 'distill' ? 'tag' : ''} ${isActive ? 'active' : ''}`}
                                                            onClick={() => setSelectedOptionIndex(idx)}
                                                        >
                                                            {modalType === 'distill' ? opt : `Option ${idx + 1}`}
                                                        </button>
                                                        {modalType === 'distill' && (
                                                            <span className="tag-tooltip-text">{opt}</span>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                    {modalType !== 'distill' && modalType !== 'elevate' && modalType !== 'reframe' && (
                                        <textarea
                                            className="modal-textarea auto-filled"
                                            value={aiSuggestionText}
                                            onChange={(e) => {
                                                if (isArrayResponse) {
                                                    const newArray = [...genResponse];
                                                    newArray[selectedOptionIndex] = e.target.value;
                                                    setGenResponse(newArray);
                                                } else {
                                                    setGenResponse(e.target.value);
                                                }
                                            }}
                                            readOnly={false}
                                            rows={8}
                                        />
                                    )}
                                </div>
                                {/* Fixed bottom actions — consistent with other operations */}
                                <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0, flexShrink: 0 }}>
                                    <button className="btn-secondary" onClick={() => setStep(1)} disabled={isLoading}>Back</button>
                                    <button className="btn-primary" onClick={handleConfirmSetup} disabled={isLoading}>
                                        {isLoading ? <><span className="btn-spinner" />Processing…</> : 'Confirm Selection'}
                                    </button>
                                </div>
                            </>
                        );
                    })()}
                </div>
            )}
        </div>
    );
}
