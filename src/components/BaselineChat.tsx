import { useState, useRef, useEffect } from 'react';
import { Send, Copy, ArrowLeftToLine, Check, Maximize2, Minimize2, MessageSquare, History, ChevronLeft } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useEditorStore } from '../store/useEditorStore';
import { markdownToHtml, transformCitations, transformCitationsToMarkdownLinks, stripLegacyRefsBlocks, filterCitedReferences } from '../utils';
import type { RefEntry } from '../types';
import { IdeaTrajectory } from './IdeaTrajectory';
import { useUiStore } from '../store/useUiStore';
import { apiFetch } from '../services/api';

interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** Structured references returned from the backend for this message */
    refsStructured?: RefEntry[];
}

export function BaselineChat() {
    const activeTabId = useEditorStore((state) => state.activeTabId);
    const activeTab = useEditorStore((state) => state.tabs.find(t => t.id === state.activeTabId));

    const [chatHistory, setChatHistory] = useState<ChatMessage[]>(() => {
        const saved = localStorage.getItem('baselineChatHistory');
        if (saved) {
            try {
                return JSON.parse(saved);
            } catch (e) {
                return [];
            }
        }
        return [];
    });

    const [chatInput, setChatInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [copiedId, setCopiedId] = useState<string | null>(null);
    const [appliedId, setAppliedId] = useState<string | null>(null);
    const [isBackendWaiting, setIsBackendWaiting] = useState(false);
    const [isExpanded, setIsExpanded] = useState(false);
    const [activeView, setActiveView] = useState<'chat' | 'trajectory'>('chat');

    const sidebarCollapsed = useUiStore(state => state.sidebarCollapsed);
    const setSidebarCollapsed = useUiStore(state => state.setSidebarCollapsed);

    const chatEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const tokenQueueRef = useRef<string[]>([]);
    const streamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isStreamActiveRef = useRef(false);

    // Bug 3: Store refs per assistant message id so Apply to Editor can use them
    const pendingRefsRef = useRef<Map<string, RefEntry[]>>(new Map());

    useEffect(() => {
        localStorage.setItem('baselineChatHistory', JSON.stringify(chatHistory));
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatHistory]);

    const handleClearChat = () => {
        if (window.confirm("Are you sure you want to clear the chat history?")) {
            setChatHistory([]);
            localStorage.removeItem('baselineChatHistory');
            pendingRefsRef.current.clear();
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

    // Bug 1 + Bug 3: convert markdown to proper HTML and forward citations to the editor
    const handleApplyToEditor = (id: string, text: string) => {
        if (!activeTabId) return;

        const refsStructured = pendingRefsRef.current.get(id) || [];

        // Bug 1: Proper markdown → HTML conversion (headings, bold, italic, lists)
        // Bug 3: Transform [PAPER:id] citation markers into <cite> elements
        let htmlContent = transformCitations(markdownToHtml(text), refsStructured);
        htmlContent = stripLegacyRefsBlocks(htmlContent);
        const actuallyCitedRefs = filterCitedReferences(htmlContent, refsStructured);

        window.dispatchEvent(new CustomEvent('editor:append', {
            detail: {
                nodeId: activeTabId,
                content: htmlContent,
                scaffoldType: 'baseline_chat',
                // Bug 3: Only the refs actually cited inline are passed — DocumentEditor
                // merges them into the tab's reference list and shows them in the panel.
                refsStructured: actuallyCitedRefs.length ? actuallyCitedRefs : undefined
            }
        }));
        setAppliedId(id);
        setTimeout(() => setAppliedId(null), 2000);
    };

    const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        setChatInput(e.target.value);
        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
            textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 150)}px`;
        }
    };

    const sendChatMessage = async () => {
        if (!chatInput.trim() || isLoading) return;

        const userText = chatInput.trim();
        const userMessage: ChatMessage = { id: Date.now().toString(), role: 'user', content: userText };
        setChatHistory((prev) => [...prev, userMessage]);
        setChatInput('');
        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
        }
        setIsLoading(true);

        const aiId = (Date.now() + 1).toString();
        // Add empty AI message placeholder to stream into
        setChatHistory((prev) => [...prev, { id: aiId, role: 'assistant', content: '' }]);

        let currentAssistantContent = '';

        // Reset and start word-by-word animation interval
        tokenQueueRef.current = [];
        isStreamActiveRef.current = true;
        setIsBackendWaiting(false);
        let displayedText = '';
        if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
        streamIntervalRef.current = setInterval(() => {
            const queue = tokenQueueRef.current;
            if (queue.length === 0) {
                // Queue is empty — show waiting dots if stream is still open
                if (isStreamActiveRef.current) setIsBackendWaiting(true);
                return;
            }
            setIsBackendWaiting(false);
            // Drain words for smooth appearance
            const batch = queue.splice(0, 3).join('');
            displayedText += batch;
            setChatHistory((prev) =>
                prev.map((msg) =>
                    msg.id === aiId ? { ...msg, content: displayedText } : msg
                )
            );
        }, 30);

        try {
            const res = await apiFetch(`/api/agent/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    operation: 'baseline_chat',
                    message: userText,
                    sessionId: activeTabId,
                    nodeContent: {
                        title: activeTab?.title || '',
                        description: activeTab?.content || ''
                    }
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

                if (parsed.token) {
                    setIsBackendWaiting(false);
                    currentAssistantContent += parsed.token;
                    // Split incoming block into words and enqueue
                    const words = parsed.token.split(/(?<=\s)|(?=\s)/);
                    tokenQueueRef.current.push(...words);
                }
                if (parsed.done) {
                    isStreamActiveRef.current = false;
                    setIsBackendWaiting(false);
                    if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);

                    // Bug 3: Capture structured refs from the done event
                    const refsStructured: RefEntry[] = parsed.refsStructured || [];
                    if (refsStructured.length) {
                        pendingRefsRef.current.set(aiId, refsStructured);
                    }

                    setChatHistory((prev) =>
                        prev.map((msg) =>
                            msg.id === aiId
                                ? { ...msg, content: currentAssistantContent, refsStructured }
                                : msg
                        )
                    );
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
        } catch (error) {
            console.error('Chat failed:', error);
            isStreamActiveRef.current = false;
            setIsBackendWaiting(false);
            if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
            setChatHistory((prev) =>
                prev.map((msg) =>
                    msg.id === aiId
                        ? { ...msg, content: currentAssistantContent + "\n\n*(Error: Failed to fetch response)*" }
                        : msg
                )
            );
        } finally {
            isStreamActiveRef.current = false;
            setTimeout(() => {
                setIsBackendWaiting(false);
                if (streamIntervalRef.current) clearInterval(streamIntervalRef.current);
                streamIntervalRef.current = null;
            }, 600);
            setIsLoading(false);
        }
    };

    return (
        <div style={{ width: sidebarCollapsed ? 0 : (isExpanded ? 800 : 450), position: 'relative', height: '100%', zIndex: 50, flexShrink: 0, transition: 'width 0.3s cubic-bezier(0.4, 0, 0.2, 1)' }}>
            {/* Floating re-expand button when collapsed */}
            {sidebarCollapsed && (
                <button
                    className="floating-collapse-btn"
                    onClick={() => setSidebarCollapsed(false)}
                    title="Expand Panel"
                >
                    <ChevronLeft size={18} />
                </button>
            )}

            {/* Main content — hidden when collapsed */}
            {!sidebarCollapsed && (
                <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#fff', borderLeft: '1px solid #e2e8f0' }}>
                    {/* Header with view toggle tabs */}
                    <div style={{ padding: '0 12px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0, height: '41px' }}>
                        <div style={{ display: 'flex', gap: '2px' }}>
                            <button
                                className={`baseline-view-tab${activeView === 'chat' ? ' active' : ''}`}
                                onClick={() => setActiveView('chat')}
                            >
                                <MessageSquare size={13} /> Chat
                            </button>
                            <button
                                className={`baseline-view-tab${activeView === 'trajectory' ? ' active' : ''}`}
                                onClick={() => setActiveView('trajectory')}
                            >
                                <History size={13} /> Trajectory
                            </button>
                        </div>
                        <div style={{ display: 'flex', gap: '8px' }}>
                            <button
                                onClick={() => setIsExpanded(!isExpanded)}
                                style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: '1px solid #e2e8f0', borderRadius: '4px', padding: '4px 8px', fontSize: '12px', cursor: 'pointer', color: '#64748b', transition: 'all 0.2s' }}
                                title={isExpanded ? "Collapse" : "Expand"}
                            >
                                {isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                                {isExpanded ? "Collapse" : "Expand"}
                            </button>
                            {activeView === 'chat' && (
                                <button
                                    onClick={handleClearChat}
                                    style={{ background: 'none', border: '1px solid #e2e8f0', borderRadius: '4px', padding: '4px 8px', fontSize: '12px', cursor: 'pointer', color: '#64748b', transition: 'all 0.2s' }}
                                >
                                    Clear History
                                </button>
                            )}
                        </div>
                    </div>

                    {activeView === 'chat' ? (
                        <>
                            {/* Bug 2: Match the same chat-history / chat-message-row / chat-bubble
                                      class structure used in the Associate / Think OTB dialogues */}
                            <div className="chat-history" style={{ padding: '24px' }}>
                                {chatHistory.length === 0 ? (
                                    <div className="empty-chat-state">
                                        <p>Start a conversation with the AI assistant.</p>
                                    </div>
                                ) : (
                                    chatHistory.map((msg) => (
                                        <div
                                            key={msg.id}
                                            style={{
                                                alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                                                maxWidth: '85%',
                                                display: 'flex',
                                                flexDirection: 'column',
                                            }}
                                        >
                                            <div className={`chat-bubble ${msg.role} ${isLoading && msg.role === 'assistant' && !msg.content.trim() ? 'typing-indicator' : ''}`}>
                                                {isLoading && msg.role === 'assistant' && !msg.content.trim() ? (
                                                    <>
                                                        <div className="typing-dot" />
                                                        <div className="typing-dot" />
                                                        <div className="typing-dot" />
                                                    </>
                                                ) : msg.role === 'assistant' ? (
                                                    <ReactMarkdown
                                                        remarkPlugins={[remarkGfm]}
                                                        components={{
                                                            a: ({ node, ...props }) => (
                                                                <a {...props} target="_blank" rel="noopener noreferrer" />
                                                            )
                                                        }}
                                                    >
                                                        {transformCitationsToMarkdownLinks(msg.content, msg.refsStructured || [])}
                                                    </ReactMarkdown>
                                                ) : (
                                                    msg.content
                                                )}
                                            </div>

                                            {msg.role === 'assistant' && msg.content && (
                                                <div style={{ display: 'flex', gap: '8px', marginTop: '6px', paddingLeft: '4px' }}>
                                                    <button
                                                        onClick={() => handleCopy(msg.id, msg.content)}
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
                                                    <button
                                                        onClick={() => handleApplyToEditor(msg.id, msg.content)}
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
                                                </div>
                                            )}
                                        </div>
                                    ))
                                )}

                                {/* Bug 2: Inter-block waiting indicator */}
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

                            <div style={{ padding: '16px', borderTop: '1px solid #e2e8f0', background: '#f8fafc', flexShrink: 0 }}>
                                <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-end', position: 'relative' }}>
                                    <textarea
                                        ref={textareaRef}
                                        value={chatInput}
                                        onChange={handleTextareaChange}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter' && !e.shiftKey) {
                                                e.preventDefault();
                                                sendChatMessage();
                                            }
                                        }}
                                        placeholder="Type a message..."
                                        style={{
                                            flex: 1,
                                            border: '1px solid #cbd5e1',
                                            borderRadius: '8px',
                                            padding: '12px',
                                            fontSize: '14px',
                                            resize: 'none',
                                            fontFamily: 'inherit',
                                            minHeight: '44px',
                                            height: '44px',
                                            maxHeight: '150px',
                                            boxSizing: 'border-box',
                                            overflowY: 'auto'
                                        }}
                                        disabled={isLoading}
                                    />
                                    <button
                                        onClick={sendChatMessage}
                                        disabled={!chatInput.trim() || isLoading}
                                        style={{
                                            background: '#3b82f6',
                                            color: 'white',
                                            border: 'none',
                                            borderRadius: '8px',
                                            padding: '0 16px',
                                            cursor: (!chatInput.trim() || isLoading) ? 'not-allowed' : 'pointer',
                                            opacity: (!chatInput.trim() || isLoading) ? 0.6 : 1,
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
                            </div>
                        </>
                    ) : (
                        <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                            <IdeaTrajectory isBaseline={true} />
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
