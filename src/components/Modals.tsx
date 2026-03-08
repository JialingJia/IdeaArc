import { useState, useRef, useEffect } from 'react';
import { useUiStore } from '../store/useUiStore';
import { X, Send, Plus } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import ReactMarkdown from 'react-markdown';
import { useStore } from '../store/useStore';
import { GraphDelta } from '../types';

const API = 'http://localhost:5001';

// ---------------------------------------------------------------------------
// Small helper: show a short-lived graphDelta notification
// ---------------------------------------------------------------------------
function GraphDeltaToast({ delta }: { delta: GraphDelta }) {
    const parts: string[] = [];
    if (delta.addedPapers > 0) parts.push(`${delta.addedPapers} paper${delta.addedPapers > 1 ? 's' : ''}`);
    if (delta.addedConcepts > 0) parts.push(`${delta.addedConcepts} concept${delta.addedConcepts > 1 ? 's' : ''}`);
    if (parts.length === 0) return null;
    return (
        <div className="graph-delta-toast">
            📚 {parts.join(' · ')} added to knowledge base
        </div>
    );
}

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
    const [criteriaList, setCriteriaList] = useState<{ name: string, description: string }[]>([{ name: '', description: '' }]);
    const [chatInput, setChatInput] = useState('');
    const [searchResults, setSearchResults] = useState<any[]>([]);
    const [searchOffset, setSearchOffset] = useState(0);
    const [isFetchingMore, setIsFetchingMore] = useState(false);
    const [selectedArticles, setSelectedArticles] = useState<string[]>([]);
    const [graphDelta, setGraphDelta] = useState<GraphDelta | null>(null);
    const [chatStarted, setChatStarted] = useState(false); // whether seed step passed
    const chatEndRef = useRef<HTMLDivElement>(null);

    const modalType = activeModal.type;

    useEffect(() => {
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatHistory]);

    // Pre-fill Elaborate search
    useEffect(() => {
        if (modalType === 'elaborate' && node) {
            setUserInput(node.data.title || '');
            setSearchResults([]);
            setSelectedArticles([]);
            setSearchOffset(0);
            setMotivation('');
        }
        if (modalType === 'associate' || modalType === 'think-outside-the-box') {
            setChatStarted(false);
            setSeedInput('');
        }
    }, [modalType]);

    // Auto-dismiss graph delta toast
    useEffect(() => {
        if (!graphDelta) return;
        const t = setTimeout(() => setGraphDelta(null), 4000);
        return () => clearTimeout(t);
    }, [graphDelta]);

    if (!modalType) return null;
    const node = nodes.find(n => n.id === activeModal.nodeId);
    if (!node) return null;

    const selectedText = activeModal.selectedText;

    const handleClose = () => {
        setStep(1);
        setUserInput('');
        setMotivation('');
        setSeedInput('');
        setCriteriaList([{ name: '', description: '' }]);
        setChatInput('');
        setSearchResults([]);
        setSearchOffset(0);
        setIsFetchingMore(false);
        setSelectedArticles([]);
        setGenResponse(null);
        setSelectedOptionIndex(0);
        setChatStarted(false);
        closeModal();
    };

    // -----------------------------------------------------------------------
    // Academic search (Elaborate)
    // -----------------------------------------------------------------------
    const handleSearch = async (isLoadMore = false) => {
        if (isLoadMore) setIsFetchingMore(true);
        else { setIsLoading(true); setSearchOffset(0); }
        const currentOffset = isLoadMore ? searchOffset + 10 : 0;
        try {
            const res = await fetch(`${API}/api/academic-search`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: userInput, offset: currentOffset })
            });
            const data = await res.json();
            if (isLoadMore) {
                setSearchResults([...searchResults, ...(data.results || [])]);
                setSearchOffset(currentOffset);
            } else {
                setSearchResults(data.results || []);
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
    const applyContent = (newContent: string, extraData?: any) => {
        if (!node) return;
        if (isTextMode) {
            const customEvent = new CustomEvent('editor:replace', {
                detail: { nodeId: node.id, content: newContent }
            });
            window.dispatchEvent(customEvent);
            addHistoryLog({ type: 'ai', action: `Applied ${modalType} to text`, nodeId: node.id });
        } else {
            const newNodeId = uuidv4();
            const plainText = newContent.replace(/<[^>]*>?/gm, '');
            const charCount = plainText.length;
            let width = 200;
            if (charCount > 100) {
                width = Math.min(200 + Math.floor(Math.sqrt(charCount - 100) * 10), 450);
            }
            addNode({
                id: newNodeId,
                type: 'ideaNode',
                position: { x: node.position.x, y: node.position.y + 150 },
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
            addEdge({ id: `edge-${node.id}-${newNodeId}`, source: node.id, target: newNodeId });
            updateNodeData(node.id, { isExpanded: true });
            addHistoryLog({ type: 'ai', action: `Generated ${modalType} node`, nodeId: newNodeId });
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
                        userInput: { nodeId: node.id, userReflections: userInput },
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);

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
                        nodeContent: { title: node.data.title, description: node.data.description },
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
                        nodeContent: { title: node.data.title, description: node.data.description },
                        userInput: { articleIds: selectedArticles, motivation },
                        context: {
                            nodeId: node.id,
                            abstractsContext: node.data.abstractsContext,
                        }
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const title = output?.title || 'Elaborated Idea';
                const outHtml = `<p>${output?.description || ''}</p>`;
                const extraData: any = { title };
                if (output?.abstractsContext) extraData.abstractsContext = output.abstractsContext;
                applyContent(outHtml, extraData);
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
                        nodeContent: { title: node.data.title, description: node.data.description },
                        userInput: criteriaList,
                        context: { nodeId: node.id }
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const references: string = data.payload?.references || '';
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
                if (references) outHtml += `<p><strong>References:</strong><br/>${references.replace(/\n/g, '<br/>')}</p>`;
                const extraData = { critiquePayload: { sourceNodeId: node.id, criteria: criteriaList } };
                applyContent(outHtml, extraData);
                setIsLoading(false);
                handleClose();
                return;
            }

            setStep(2);
        } catch (error) {
            console.error('API Error:', error);
            setGenResponse("Failed to connect to the AI backend. Is the Flask server running?");
            setStep(2);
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
                        nodeContent: { title: node.data.title, description: node.data.description },
                        context: { selectedDirection, nodeId: node.id }
                    })
                });
                const data = await res.json();
                if (data.graphDelta) setGraphDelta(data.graphDelta);
                const output = data.payload?.output;
                const title = output?.title || 'Reframed Idea';
                const outHtml = `<p>${output?.description || ''}</p>`;
                applyContent(outHtml, { title });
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
            if ((modalType === 'distill' || modalType === 'elevate') && resultText && node.id) {
                // Fire-and-forget — don't block the user
                fetch(`${API}/api/agent`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        operation: 'register-concept',
                        userInput: { nodeId: node.id, conceptLabel: resultText.slice(0, 120) }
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
    };

    const handleSendChatMessage = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!chatInput.trim()) return;
        const messageText = chatInput;
        setChatInput('');
        addChatMessage('user', messageText);
        const aiMessageId = uuidv4();
        addChatMessage('assistant', '', aiMessageId);
        try {
            const response = await fetch(`${API}/api/agent/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: modalType,
                    sessionId: node.id,
                    message: messageText,
                    nodeContent: { title: node.data.title, description: node.data.description }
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
        }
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
                    sessionId: node.id,
                    nodeContent: { title: node.data.title, description: node.data.description }
                })
            });
            const data = await res.json();
            if (data.graphDelta) setGraphDelta(data.graphDelta);
            const output = data.payload?.output;
            const title = output?.title || 'Synthesized Idea';
            const outHtml = `<p>${output?.description || ''}</p>`;
            applyContent(outHtml, { title });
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
    else if (modalType === 'associate') { title = 'Associate Ideas (Dialogue)' }
    else if (modalType === 'think-outside-the-box') { title = 'Think Outside the Box (Dialogue)' }
    else if (modalType === 'revise') { title = 'Revise Text'; question = 'Describe a specific focus for the revision (optional):' }

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------
    return (
        <div className="modal-overlay">
            {/* Graph delta toast */}
            {graphDelta && (graphDelta.addedPapers > 0 || graphDelta.addedConcepts > 0) && (
                <GraphDeltaToast delta={graphDelta} />
            )}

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
                                                ? 'Ask me about cross-domain connections, analogies, or request ArXiv papers to ground the discussion.'
                                                : 'Let\'s challenge the assumptions of your idea. Ask me anything or request ArXiv papers to ground the discussion.'}
                                        </p>
                                    </div>
                                ) : (
                                    chatHistory.map((msg) => (
                                        <div key={msg.id} className={`chat-message-row ${msg.role}`}>
                                            <div className={`chat-bubble ${msg.role}`}>
                                                <ReactMarkdown
                                                    components={{
                                                        a: ({ node, ...props }) => (
                                                            <a {...props} target="_blank" rel="noopener noreferrer" />
                                                        )
                                                    }}
                                                >
                                                    {msg.content}
                                                </ReactMarkdown>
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
                        <>
                            <div className="modal-body" style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                                {/* Paper search */}
                                <div style={{ paddingBottom: '4px' }}>
                                    <div style={{ display: 'flex', gap: '4px' }}>
                                        <input
                                            type="text"
                                            value={userInput}
                                            onChange={e => setUserInput(e.target.value)}
                                            className="modal-textarea"
                                            style={{ flexGrow: 1, minHeight: '40px', padding: '8px' }}
                                            placeholder="Search ArXiv for related papers..."
                                        />
                                        <button className="btn-secondary" onClick={() => handleSearch(false)} disabled={isLoading}>Search</button>
                                    </div>
                                </div>
                                <div
                                    className="search-results-list"
                                    onScroll={handleScroll}
                                    style={{ display: 'flex', flexDirection: 'column', gap: '10px', flex: 1, overflowY: 'auto', paddingRight: '4px' }}
                                >
                                    {searchResults.length === 0 ? (
                                        <p style={{ fontSize: '12px', color: '#64748b', textAlign: 'center' }}>Search to find relevant literature.</p>
                                    ) : searchResults.map((paper: any) => (
                                        <label key={paper.id} style={{ display: 'flex', gap: '8px', padding: '8px', background: selectedArticles.includes(paper.id) ? 'rgba(59, 130, 246, 0.05)' : 'rgba(0,0,0,0.02)', borderRadius: '8px', cursor: 'pointer', border: selectedArticles.includes(paper.id) ? '1px solid var(--primary-color)' : '1px solid transparent' }}>
                                            <input
                                                type="checkbox"
                                                checked={selectedArticles.includes(paper.id)}
                                                onChange={(e) => {
                                                    if (e.target.checked) setSelectedArticles([...selectedArticles, paper.id]);
                                                    else setSelectedArticles(selectedArticles.filter(id => id !== paper.id));
                                                }}
                                                style={{ marginTop: '4px' }}
                                            />
                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                                <span style={{ fontSize: '14px', fontWeight: 600, color: '#334155' }}>{paper.title}</span>
                                                <span style={{ fontSize: '12px', color: '#64748b' }}>{paper.authors?.join(', ')} • {paper.year} • {paper.venue}</span>
                                                <span style={{ fontSize: '12px', color: '#475569', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{paper.abstract}</span>
                                            </div>
                                        </label>
                                    ))}
                                    {isFetchingMore && (
                                        <div style={{ padding: '10px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>Loading more papers...</div>
                                    )}
                                </div>
                                {/* Motivation field (2nd friction) */}
                                {selectedArticles.length > 0 && (
                                    <div style={{ paddingTop: '10px', borderTop: '1px solid #e2e8f0' }}>
                                        <label className="modal-label" style={{ marginBottom: '6px', display: 'block' }}>
                                            Briefly describe your motivation — why does your idea stand out?
                                        </label>
                                        <textarea
                                            className="modal-textarea"
                                            value={motivation}
                                            onChange={e => setMotivation(e.target.value)}
                                            rows={2}
                                            placeholder="e.g. Unlike prior work, my idea addresses X by doing Y..."
                                        />
                                    </div>
                                )}
                            </div>
                            <div className="modal-actions" style={{ padding: '16px 24px', borderTop: '1px solid #e2e8f0', marginTop: 0 }}>
                                <button className="btn-secondary" onClick={handleClose} disabled={isLoading}>Cancel</button>
                                <button className="btn-primary" onClick={handleNextStep} disabled={isLoading || selectedArticles.length === 0}>
                                    {isLoading ? 'Generating Elaborated Idea...' : `Elaborate with ${selectedArticles.length} paper(s)`}
                                </button>
                            </div>
                        </>
                    ) : step === 1 ? (
                        <>
                            <div className="modal-body" style={{ flexGrow: 1, overflowY: 'auto' }}>
                                {modalType === 'critique' ? (
                                    <>
                                        <label className="modal-label">Define Critique Criteria:</label>
                                        <div className="criteria-list" style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxHeight: '50vh', overflowY: 'auto' }}>
                                            {criteriaList.map((crit, idx) => (
                                                <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: '5px', padding: '10px', background: 'rgba(0,0,0,0.05)', borderRadius: '8px' }}>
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
                                                        style={{ minHeight: '30px', padding: '8px' }}
                                                    />
                                                    <textarea
                                                        placeholder="Description (e.g. Does this idea offer a new perspective?)"
                                                        value={crit.description}
                                                        onChange={e => {
                                                            const newList = [...criteriaList];
                                                            newList[idx].description = e.target.value;
                                                            setCriteriaList(newList);
                                                        }}
                                                        className="modal-textarea"
                                                        rows={3}
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                        <button
                                            className="btn-secondary"
                                            onClick={() => setCriteriaList([...criteriaList, { name: '', description: '' }])}
                                            style={{ marginTop: '10px', alignSelf: 'flex-start', padding: '6px 10px', display: 'flex', alignItems: 'center' }}
                                        >
                                            <Plus size={14} style={{ marginRight: '5px' }} /> Add Criterion
                                        </button>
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
                                    {isLoading ? 'Processing...' : 'Enter to Confirm'}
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
                                        {isLoading ? 'Processing...' : 'Confirm Selection'}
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
