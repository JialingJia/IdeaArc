import { useState, useRef, useEffect } from 'react';
import { Send, Copy, ArrowLeftToLine, Check, Maximize2, Minimize2 } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { useEditorStore } from '../store/useEditorStore';

import { apiFetch } from '../services/api';

interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
}

export function BaselineChat() {
    const activeTabId = useEditorStore((state) => state.activeTabId);
    const tabs = useEditorStore((state) => state.tabs);
    const activeTab = tabs.find((t) => t.id === activeTabId);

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
    const chatEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const tokenQueueRef = useRef<string[]>([]);
    const streamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const isStreamActiveRef = useRef(false);

    useEffect(() => {
        localStorage.setItem('baselineChatHistory', JSON.stringify(chatHistory));
        chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [chatHistory]);

    const handleClearChat = () => {
        if (window.confirm("Are you sure you want to clear the chat history?")) {
            setChatHistory([]);
            localStorage.removeItem('baselineChatHistory');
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

    const handleApplyToEditor = (id: string, text: string) => {
        if (!activeTabId) return;
        const htmlContent = text.split('\n').filter(p => p.trim() !== '').map(p => `<p>${p}</p>`).join('');
        window.dispatchEvent(new CustomEvent('editor:append', {
            detail: { nodeId: activeTabId, content: htmlContent, scaffoldType: 'baseline_chat' }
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
        // Add empty AI message to stream into
        setChatHistory((prev) => [...prev, { id: aiId, role: 'assistant', content: '' }]);

        let currentAssistantContent = '';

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
                    sessionId: activeTabId
                })
            });
            if (!res.body) throw new Error("No readable stream");
            const reader = res.body.getReader();
            const decoder = new TextDecoder();

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                    const chunk = decoder.decode(value, { stream: true });
                    const lines = chunk.split('\n');
                    for (const line of lines) {
                        if (line.startsWith('data: ')) {
                            const dataStr = line.slice(5).trim();
                            if (!dataStr) continue;
                            try {
                                const parsed = JSON.parse(dataStr);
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
                                    setChatHistory((prev) =>
                                        prev.map((msg) =>
                                            msg.id === aiId ? { ...msg, content: currentAssistantContent } : msg
                                        )
                                    );
                                }
                                if (parsed.error) {
                                    console.error('SSE Error:', parsed.error);
                                }
                            } catch (e) {
                                console.error('Parse error on chunk', dataStr);
                            }
                        }
                    }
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
        <div style={{ width: isExpanded ? 800 : 450, position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', background: '#fff', borderLeft: '1px solid #e2e8f0', zIndex: 50, flexShrink: 0, transition: 'width 0.3s cubic-bezier(0.4, 0, 0.2, 1)' }}>
            <div style={{ padding: '16px 24px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
                <h3 style={{ margin: 0, fontSize: '16px', color: '#0f172a' }}>Chat</h3>
                <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                        onClick={() => setIsExpanded(!isExpanded)}
                        style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: '1px solid #e2e8f0', borderRadius: '4px', padding: '4px 8px', fontSize: '12px', cursor: 'pointer', color: '#64748b', transition: 'all 0.2s' }}
                        title={isExpanded ? "Collapse" : "Expand"}
                    >
                        {isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                        {isExpanded ? "Collapse" : "Expand"}
                    </button>
                    <button
                        onClick={handleClearChat}
                        style={{ background: 'none', border: '1px solid #e2e8f0', borderRadius: '4px', padding: '4px 8px', fontSize: '12px', cursor: 'pointer', color: '#64748b', transition: 'all 0.2s' }}
                    >
                        Clear History
                    </button>
                </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto', padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {chatHistory.length === 0 ? (
                    <div style={{ textAlign: 'center', color: '#64748b', fontSize: '14px', marginTop: '20px' }}>
                        Start a conversation with the AI assistant.
                    </div>
                ) : (
                    chatHistory.map((msg) => (
                        <div
                            key={msg.id}
                            style={{
                                alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                                maxWidth: '85%',
                            }}
                        >
                            <div
                                style={{
                                    background: msg.role === 'user' ? '#3b82f6' : '#f1f5f9',
                                    color: msg.role === 'user' ? 'white' : '#334155',
                                    padding: '12px 16px',
                                    borderRadius: '12px',
                                    borderBottomRightRadius: msg.role === 'user' ? '4px' : '12px',
                                    borderBottomLeftRadius: msg.role === 'assistant' ? '4px' : '12px',
                                    fontSize: '14px',
                                    lineHeight: '1.5',
                                }}
                            >
                                {msg.role === 'assistant' ? (
                                    <div className="prose prose-sm"><ReactMarkdown>{msg.content}</ReactMarkdown></div>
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
                {/* Inter-block loading: stream open but queue drained */}
                {isBackendWaiting && (
                    <div style={{ display: 'flex', justifyContent: 'flex-start', marginBottom: '16px', padding: '0 24px' }}>
                        <div style={{
                            maxWidth: '70%',
                            padding: '12px 16px',
                            borderRadius: '12px',
                            background: '#f1f5f9',
                            color: '#1e293b'
                        }}>
                            <div className="typing-indicator" style={{ display: 'flex', gap: '4px', alignItems: 'center', height: '14px' }}>
                                <div className="typing-dot" style={{ width: '6px', height: '6px', background: '#94a3b8', borderRadius: '50%', animation: 'typing 1.4s infinite ease-in-out' }} />
                                <div className="typing-dot" style={{ width: '6px', height: '6px', background: '#94a3b8', borderRadius: '50%', animation: 'typing 1.4s infinite ease-in-out', animationDelay: '0.2s' }} />
                                <div className="typing-dot" style={{ width: '6px', height: '6px', background: '#94a3b8', borderRadius: '50%', animation: 'typing 1.4s infinite ease-in-out', animationDelay: '0.4s' }} />
                            </div>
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
        </div>
    );
}
