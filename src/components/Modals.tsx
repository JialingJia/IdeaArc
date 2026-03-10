import { useState, useRef, useEffect } from 'react';
import { useUiStore } from '../store/useUiStore';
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
    const { activeModal, closeModal, chatHistory, addChatMessage } = useUiStore();
    const { nodes, addNode, addEdge, addHistoryLog, updateNodeData } = useStore();

    const [step, setStep] = useState(1);
    const [isLoading, setIsLoading] = useState(false);
    const [genResponse, setGenResponse] = useState<any>(null);
    const [selectedOptionIndex, setSelectedOptionIndex] = useState<number>(0);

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
    const [importUrl, setImportUrl] = useState('');
    const chatEndRef = useRef<HTMLDivElement>(null);

    const modalType = activeModal.type;
    const node = nodes.find(n => n.id === activeModal.nodeId);

    useEffect(() => {
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatHistory]);

    // Pre-fill Elaborate search
    useEffect(() => {
        if (modalType === 'elaborate' && node) {
            setUserInput(node?.data.title || '');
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
    if (!node && modalType !== 'chatgpt-import') return null;

    const selectedText = activeModal.selectedText;

    const handleClose = () => {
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
        setIsSelectedExpanded(true);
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
        if (!node) return null;
        if (isTextMode) {
            const customEvent = new CustomEvent('editor:replace', {
                detail: { nodeId: node?.id, content: newContent }
            });
            window.dispatchEvent(customEvent);
            addHistoryLog({ type: 'ai', action: `Applied ${modalType} to text`, nodeId: node?.id || '' });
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
                id: `edge-${node?.id}-${newNodeId}`,
                source: node?.id || '',
                target: newNodeId,
                label: modalType // Add descriptive label for all core scaffolding functions
            });

            // Link parent idea to new idea in backend Knowledge Graph
            fetch(`${API}/api/graph/link-batch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sourceId: node?.id,
                    sourceContent: { title: node?.data.title, description: node?.data.description },
                    targetIds: [newNodeId],
                    edgeType: "spawned_from"
                })
            }).catch(console.error);

            updateNodeData(node?.id || '', { isExpanded: true });
            addHistoryLog({ type: 'ai', action: `Generated ${modalType} node`, nodeId: newNodeId });
            return newNodeId;
        }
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
                        userInput: { nodeId: node?.id, userReflections: userInput },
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
                            sourceId: node?.id,
                            targetIds: extraPaperIds,
                            edgeType: "cites",
                            sourceContent: { title: node?.data.title, description: node?.data.description }
                        })
                    }).then(r => r.json()).then(d => {
                        if (d.graphDelta) setGraphDelta(d.graphDelta);
                    }).catch(console.error);
                }

                if (modalType === 'distill' && Array.isArray(genResponse) && Array.isArray(data.payload?.output) && step === 2) {
                    setGenResponse([...genResponse, ...data.payload.output]);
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
                        nodeContent: { title: node?.data.title, description: node?.data.description },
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
                        nodeContent: { title: node?.data.title, description: node?.data.description },
                        userInput: { articleIds: selectedArticles, motivation },
                        context: {
                            nodeId: node?.id,
                            abstractsContext: node?.data.abstractsContext,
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
                const newNodeId = applyContent(outHtml, extraData);

                // Link papers to newly generated idea node
                if (newNodeId && selectedArticles.length > 0) {
                    try {
                        const linkRes = await fetch(`${API}/api/graph/link-batch`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                sourceId: newNodeId,
                                targetIds: selectedArticles,
                                edgeType: 'cites',
                                sourceContent: { title, description: output?.description || '' }
                            })
                        });
                        const linkData = await linkRes.json();
                        if (linkData.graphDelta) setGraphDelta(linkData.graphDelta);
                    } catch (err) {
                        console.error('Failed to link selected articles', err);
                    }
                }

                setIsLoading(false);
                handleClose();
                return;

                // --- CRITIQUE ---
            } else if (modalType === 'critique') {
                const res = await fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'critique',
                        nodeContent: { title: node?.data.title, description: node?.data.description },
                        userInput: criteriaList,
                        context: { nodeId: node?.id }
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
                const extraData = { critiquePayload: { sourceNodeId: node?.id, criteria: criteriaList } };
                const newNodeId = applyContent(outHtml, extraData);

                if (newNodeId) {
                    const extraPaperIds = data.payload?.paperIds || [];
                    if (extraPaperIds.length > 0) {
                        fetch(`${API}/api/graph/link-batch`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                sourceId: newNodeId,
                                sourceContent: { title: "Critique Summary", description: outHtml },
                                targetIds: extraPaperIds,
                                edgeType: "cites"
                            })
                        }).then(r => r.json()).then(d => {
                            if (d.graphDelta) setGraphDelta(d.graphDelta);
                        }).catch(console.error);
                    }
                }

                setIsLoading(false);
                handleClose();
                return;
            }

            if (['distill', 'elevate', 'revise', 'reframe'].includes(modalType as string)) {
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
                        nodeContent: { title: node?.data.title, description: node?.data.description },
                        context: { selectedDirection, nodeId: node?.id }
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const title = output?.title || 'Reframed Idea';
                const refsHtml = buildRefsHtml(data.payload?.refs || '');
                const outHtml = `<p>${output?.description || ''}</p>${refsHtml}`;
                const newNodeId = applyContent(outHtml, { title });
                if (newNodeId) {
                    const extraPaperIds = data.payload?.paperIds || [];
                    if (extraPaperIds.length > 0) {
                        fetch(`${API}/api/graph/link-batch`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                sourceId: newNodeId,
                                sourceContent: { title, description: outHtml },
                                targetIds: extraPaperIds,
                                edgeType: "cites"
                            })
                        }).then(r => r.json()).then(d => {
                            if (d.graphDelta) setGraphDelta(d.graphDelta);
                        }).catch(console.error);
                    }
                }
            } catch (error) {
                console.error(error);
            } finally {
                setIsLoading(false);
                handleClose();
            }
        } else if (isTextMode) {
            const resultText = Array.isArray(genResponse)
                ? genResponse[selectedOptionIndex]
                : (typeof genResponse === 'string' ? genResponse : JSON.stringify(genResponse));
            applyContent(resultText);

            // Write selected concept to Knowledge Graph (distill / elevate only)
            if ((modalType === 'distill' || modalType === 'elevate') && resultText && node?.id) {
                // Fire-and-forget — don't block the user
                fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'register-concept',
                        userInput: { nodeId: node?.id, conceptLabel: resultText.slice(0, 120) }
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
        // After seed friction question answered, open chat
        setChatStarted(true);
        if (seedInput.trim()) {
            sendChatMessage(seedInput);
        }
    };

    const sendChatMessage = async (messageText: string) => {
        if (!messageText.trim()) return;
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
                    sessionId: node?.id,
                    message: messageText,
                    nodeContent: { title: node?.data.title, description: node?.data.description }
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
                        } catch { /* ignore partial parse */ }
                    }
                }
            }
        } catch (error) {
            console.error('Chat error:', error);
            useUiStore.getState().updateChatMessage(aiMessageId, "Error connecting to backend.");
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
        try {
            // synthesize uses the same /api/agent endpoint (no streaming)
            const synthesizeOp = modalType === 'associate' ? 'associate-synthesize' : 'think-outside-the-box-synthesize';
            const res = await fetch(`${API}/api/agent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: synthesizeOp,
                    sessionId: node?.id,
                    nodeContent: { title: node?.data.title, description: node?.data.description }
                })
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output;
            const title = output?.title || 'Synthesized Idea';
            const refsHtml = buildRefsHtml(data.payload?.refs || '');
            const outHtml = `<p>${output?.description || ''}</p>${refsHtml}`;

            // Generate ID upfront so we can link it
            const newNodeId = uuidv4();
            const createdNodeId = applyContent(outHtml, { title }, newNodeId);

            // If there are papers discussed, link them to the newly created node
            const extraPaperIds = data.payload?.paperIds || [];
            if (createdNodeId && extraPaperIds.length > 0) {
                try {
                    const linkRes = await fetch(`${API}/api/graph/link-batch`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            sourceId: createdNodeId,
                            targetIds: extraPaperIds,
                            edgeType: 'cites',
                            sourceContent: { title, description: output?.description || '' }
                        })
                    });
                    const linkData = await linkRes.json();
                    if (linkData.graphDelta) setGraphDelta(linkData.graphDelta);
                } catch (linkError) {
                    console.error('Failed to link papers to new node', linkError);
                }
            }
        } catch (error) {
            console.error(error);
        } finally {
            setIsLoading(false);
            handleClose();
        }
    };

    // -----------------------------------------------------------------------
    // Mode helpers
    // -----------------------------------------------------------------------
    const isTextMode = modalType === 'distill' || modalType === 'elevate' || modalType === 'revise';
    const isChatMode = modalType === 'associate' || modalType === 'think-outside-the-box';

    const SEED_QUESTIONS: Record<string, string> = {
        associate: "Specify potential similar concepts or domains from other fields that this idea might connect to:",
        'think-outside-the-box': "What fundamental principles or assumptions does this idea rely on?",
    };

    let title = 'AI Operation';
    let question = 'Provide your thoughts...';
    let aiSuggestion = 'Mocked AI output based on your input.';
    if (modalType === 'distill') { title = 'Distill Idea'; question = `Suggest sub-dimensional concepts related to "${selectedText}":` }
    else if (modalType === 'elevate') { title = 'Elevate Idea'; question = `Suggest overarching concepts that "${selectedText}" connects to:` }
    else if (modalType === 'reframe') { title = 'Reframe Idea'; question = 'What other research domains could this idea relate to?' }
    else if (modalType === 'elaborate') { title = 'Elaborate Idea' }
    else if (modalType === 'critique') { title = 'Critique Idea' }
    else if (modalType === 'chatgpt-import') { title = 'Import ChatGPT Idea Trajectory' }
    else if (modalType === 'associate') { title = 'Associate Ideas (Dialogue)' }
    else if (modalType === 'think-outside-the-box') { title = 'Think Outside the Box (Dialogue)' }
    else if (modalType === 'revise') { title = 'Revise Text'; question = 'Describe a specific focus for the revision (optional):' }

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------
    return (
        <div className="modal-overlay">
            {isChatMode ? (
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
                                <form onSubmit={handleSendChatMessage} className="chat-form">
                                    <input
                                        type="text"
                                        value={chatInput}
                                        onChange={(e) => setChatInput(e.target.value)}
                                        placeholder="Type your message..."
                                        className="chat-input"
                                        autoFocus
                                    />
                                    <button type="submit" className="chat-send-btn" disabled={!chatInput.trim()}>
                                        <Send size={16} />
                                    </button>
                                </form>
                                <button className="btn-primary conclude-btn" onClick={handleConcludeChat} disabled={isLoading}>
                                    {isLoading ? 'Synthesizing...' : 'Conclude Dialogue & Save to Idea'}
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
                        if (isArrayResponse && genResponse.length > 0) aiSuggestionText = genResponse[selectedOptionIndex] || '';
                        else if (typeof genResponse === 'string') aiSuggestionText = genResponse;
                        else if (genResponse) aiSuggestionText = `Title: ${genResponse.title || ''}\n\n${genResponse.description || ''}`;
                        else aiSuggestionText = aiSuggestion;

                        return (
                            <>
                                {/* Scrollable suggestions area */}
                                <div className="modal-body" style={{ flex: 1, overflowY: 'auto', paddingBottom: 0 }}>
                                    <label className="modal-label">AI Suggestions:</label>
                                    {isArrayResponse && (
                                        <div className={`suggestion-tabs ${modalType === 'distill' ? 'tags-layout' : ''}`}>
                                            {genResponse.map((opt: string, idx: number) => (
                                                /* Tooltip wrapper — overflow:visible so the tooltip isn't clipped */
                                                <div key={idx} className="tag-tooltip-wrapper">
                                                    <button
                                                        className={`suggestion-tab ${modalType === 'distill' ? 'tag' : ''} ${selectedOptionIndex === idx ? 'active' : ''}`}
                                                        onClick={() => setSelectedOptionIndex(idx)}
                                                    >
                                                        {modalType === 'distill' ? opt : `Option ${idx + 1}`}
                                                    </button>
                                                    {/* Tooltip rendered as sibling — not clipped by button's overflow:hidden */}
                                                    {modalType === 'distill' && (
                                                        <span className="tag-tooltip-text">{opt}</span>
                                                    )}
                                                </div>
                                            ))}
                                            {modalType === 'distill' && (
                                                <button
                                                    className="btn-icon-small tag-plus"
                                                    onClick={handleNextStep}
                                                    disabled={isLoading}
                                                    title="Load more options"
                                                >
                                                    <Plus size={14} />
                                                </button>
                                            )}
                                        </div>
                                    )}
                                    {modalType !== 'distill' && (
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
