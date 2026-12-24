import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { Copy, Check, Crosshair, FilePlus } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChatHtml } from './ChatHtml';
import { MermaidDiagram } from '../tiptap/MermaidDiagram';
import { transformCitationsToMarkdownLinks, citeLinksFromHtml } from '../utils';
import type { RefEntry, FunctionType } from '../types';
import type { IdeaEvaluation } from './AutoEvaluation';
import type { AutoRun } from '../autoRun';
import { skillByKey } from '../skills';

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    /** Structured references returned from the backend for this message */
    refsStructured?: RefEntry[];
    /** Which skill produced this message (for a labeled badge on the bubble). */
    skill?: FunctionType;
    /** Pre-rendered HTML body (scaffold result); rendered instead of markdown,
        with `content` used as the optional "what I did" preamble. */
    html?: string;
    /** Markdown source of a scaffold result. When present the chat renders it with
        ReactMarkdown (full GFM, like plain chat); `html` stays for Add to editor.
        Results saved before this field existed fall back to `html`. */
    markdown?: string;
    /** Plain-text form of an html scaffold body, used for the Copy button and
        study logging (the visible `content` rationale may be empty). */
    plainText?: string;
    /** Auto mode: the run's steps (rendered by AutoRunBlock). The final idea is a separate message. */
    autoRun?: AutoRun;
    /** The final idea of an auto run: the user's Keep/Discard and ratings. */
    evaluation?: IdeaEvaluation;
    /** Tour-guide message (or a tap on one of its chips). Kept out of grounding and logs. */
    intro?: boolean;
    /** Quick-reply chips and one-tap "Try <move>" suggestions from the guide. */
    introChips?: string[];
    introTry?: string[];
    /** Example-idea chips (short title + fuller description sent as the user's idea). */
    introIdeas?: { title: string; body: string }[];
    /** Plain-chat tour: ready-to-send prompt chips (click fills the input box). */
    introAsks?: { label: string; prompt: string }[];
    /** Elaborate walkthrough: search query + motivation the guide lined up. */
    introElab?: { query: string; motivation: string };
    /** Decompose walkthrough: the broad term the guide suggested breaking down. */
    introDecomp?: string;
}

/** Message ids whose scaffold result was generated live this session and should fade in
    paragraph by paragraph. Reloaded or remounted-after-finish messages are not in it, so
    history never replays the animation. */
export const liveRevealIds = new Set<string>();

/** Stable handlers shared by every message (the parent keeps them identity-stable). */
export interface ChatMessageActions {
    copy: (id: string, text: string) => void;
    addToEditor: (msg: ChatMessage) => void;
    toggleTarget: (id: string) => void;
    toggleSynthSource: (msg: ChatMessage) => void;
    /** A live paragraph reveal finished (or was skipped). */
    revealDone: (id: string) => void;
}

// Defined once at module level. Inline objects/functions here would give
// ReactMarkdown new component types on every render, which remounts the
// rendered subtree — and re-runs every mermaid diagram — on each keystroke.
export const REMARK_PLUGINS = [remarkGfm];

/** Repair a common model formatting slip before rendering: "##💡 Title" (no space
    after the hashes) is not a heading in CommonMark, so it would show literally.
    Only ##–###### is repaired (a lone "#1 priority" stays text), and fenced code
    blocks are left untouched. */
export function normalizeChatMarkdown(md: string): string {
    if (!md) return md;
    return md
        .split(/(^(?:```|~~~)[\s\S]*?^(?:```|~~~)[^\n]*$)/m)
        .map((part, i) => (i % 2 === 1 ? part : part.replace(/^([ \t]{0,3}#{2,6})(?=[^\s#])/gm, '$1 ')))
        .join('');
}
export const MD_COMPONENTS: Components = {
    a: ({ node, ...props }) => (
        <a {...props} target="_blank" rel="noopener noreferrer" />
    ),
    // Render fenced ```mermaid blocks as interactive diagrams;
    // all other code passes through untouched.
    code: ({ node, className, children, ...props }) => {
        if (/\blanguage-mermaid\b/.test(className || '')) {
            return (
                <div className="mermaid-node">
                    <MermaidDiagram source={String(children).replace(/\n$/, '')} />
                </div>
            );
        }
        return <code className={className} {...props}>{children}</code>;
    },
    // Unwrap the <pre> around a mermaid block so the diagram is
    // not nested in a code frame; ordinary code keeps its <pre>.
    pre: ({ node, children, ...props }) => {
        const child: any = Array.isArray(children) ? children[0] : children;
        const cls = child?.props?.className || '';
        if (/\blanguage-mermaid\b/.test(cls)) return <>{children}</>;
        return <pre {...props}>{children}</pre>;
    },
};

const actionBtnStyle = (active: boolean, activeBg: string, activeBorder: string) => ({
    display: 'flex', alignItems: 'center', gap: '4px',
    background: 'none', border: '1px solid #e2e8f0',
    borderRadius: '4px', padding: '4px 8px',
    fontSize: '11px', color: '#64748b', cursor: 'pointer',
    transition: 'all 0.2s', backgroundColor: active ? activeBg : 'transparent',
    borderColor: active ? activeBorder : '#e2e8f0',
});

interface Props {
    msg: ChatMessage;
    sessionRefs: RefEntry[];
    /** This bubble is the empty assistant placeholder of the in-flight reply. */
    showTyping: boolean;
    /** Step text for the typing indicator (only read while showTyping). */
    statusText: string;
    copied: boolean;
    added: boolean;
    isTarget: boolean;
    synthesizeSelecting: boolean;
    synthSelected: boolean;
    /** First-run tour: pulse the Select-to-synthesize button so the user finds it. */
    tourHighlight?: boolean;
    isBaseline: boolean;
    actions: ChatMessageActions;
}

/**
 * One chat transcript entry. Memoized so typing in the composer or streaming a
 * reply re-renders only the message whose props changed, instead of re-parsing
 * the markdown of the whole conversation on every update.
 */
export const ChatMessageItem = memo(function ChatMessageItem({
    msg, sessionRefs, showTyping, statusText, copied, added, isTarget,
    synthesizeSelecting, synthSelected, tourHighlight = false, isBaseline, actions,
}: Props) {
    // Decided once, at mount (the placeholder bubble): was this result generated live?
    const revealRef = useRef(liveRevealIds.has(msg.id));
    const onRevealed = useCallback(() => actions.revealDone(msg.id), [actions, msg.id]);
    const markdown = useMemo(
        () => (msg.role !== 'assistant' ? ''
            : msg.markdown ? normalizeChatMarkdown(transformCitationsToMarkdownLinks(msg.markdown, sessionRefs))
            : !msg.html ? normalizeChatMarkdown(transformCitationsToMarkdownLinks(msg.content, sessionRefs)) : ''),
        [msg.role, msg.html, msg.markdown, msg.content, sessionRefs],
    );
    // A live markdown scaffold result fades in via CSS (staggered blocks). Report
    // the reveal as done once it has played, so the tour guide speaks after it.
    const revealMd = revealRef.current && !!msg.markdown;
    useEffect(() => {
        if (!revealMd) return;
        const t = setTimeout(onRevealed, 2000);
        return () => clearTimeout(t);
    }, [revealMd, onRevealed]);
    const linkedHtml = useMemo(
        () => (msg.html ? citeLinksFromHtml(msg.html, sessionRefs) : ''),
        [msg.html, sessionRefs],
    );

    const loadingIndicator = statusText ? (
        <div className="chat-status">
            <span className="chat-status-pulse" />
            <span>{statusText}</span>
        </div>
    ) : (
        <>
            <div className="typing-dot" />
            <div className="typing-dot" />
            <div className="typing-dot" />
        </>
    );

    return (
        <div
            style={{
                // User turns stay right-aligned bubbles; assistant output
                // spans the full message column with no box around it.
                alignSelf: msg.role === 'user' ? 'flex-end' : 'stretch',
                maxWidth: msg.role === 'user' ? '85%' : '100%',
                display: 'flex',
                flexDirection: 'column',
            }}
        >
            <div className={`chat-bubble ${msg.role} ${showTyping ? 'typing-indicator' : ''} ${synthesizeSelecting && msg.role === 'assistant' && synthSelected ? 'synth-selected' : ''}`}>
                {showTyping ? (
                    loadingIndicator
                ) : msg.role === 'assistant' && msg.markdown ? (
                    // Scaffold result with markdown source: same renderer as plain chat.
                    <>
                        {msg.skill && (
                            <span className="chat-step-badge" style={{ background: skillByKey[msg.skill].color }}>
                                {skillByKey[msg.skill].label}
                            </span>
                        )}
                        {msg.content && <p className="chat-step-rationale">{msg.content}</p>}
                        <div className={`chat-step-body${revealMd ? ' chat-reveal-md chat-reveal-stagger' : ''}`}>
                            <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
                                {markdown}
                            </ReactMarkdown>
                        </div>
                    </>
                ) : msg.role === 'assistant' && msg.html ? (
                    // Scaffold sequence result: rationale preamble + pre-rendered
                    // HTML body (citations already linked backend-side).
                    <>
                        {msg.skill && (
                            <span className="chat-step-badge" style={{ background: skillByKey[msg.skill].color }}>
                                {skillByKey[msg.skill].label}
                            </span>
                        )}
                        {msg.content && <p className="chat-step-rationale">{msg.content}</p>}
                        <ChatHtml className="chat-step-body" html={linkedHtml} reveal={revealRef.current} onRevealed={onRevealed} />
                    </>
                ) : msg.role === 'assistant' ? (
                    // Streaming reply. Prose scaffolds (Associate / Think Outside
                    // the Box) set msg.skill — give them the same skill badge +
                    // .chat-step-body card styling as structured result cards;
                    // plain chat leaves skill undefined and renders bare.
                    <>
                        {msg.skill && (
                            <span className="chat-step-badge" style={{ background: skillByKey[msg.skill].color }}>
                                {skillByKey[msg.skill].label}
                            </span>
                        )}
                        <div className={[msg.skill ? 'chat-step-body' : '', revealRef.current ? 'chat-reveal-md' : ''].filter(Boolean).join(' ') || undefined}>
                            <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
                                {markdown}
                            </ReactMarkdown>
                        </div>
                    </>
                ) : (
                    // User turn — plain text. A scaffolded turn leads with the
                    // scaffold name folded into the text ("Frame: <selection>"),
                    // so no separate badge is needed.
                    msg.content
                )}
            </div>

            {msg.role === 'assistant' && !msg.intro && (msg.content || msg.plainText) && (
                <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                    <button
                        onClick={() => actions.copy(msg.id, msg.content || msg.plainText || '')}
                        style={actionBtnStyle(copied, '#f0fdf4', '#bbf7d0')}
                        title="Copy to clipboard"
                    >
                        {copied ? <Check size={12} color="#16a34a" /> : <Copy size={12} />}
                        {copied ? 'Copied' : 'Copy'}
                    </button>
                    <button
                        onClick={() => actions.addToEditor(msg)}
                        style={actionBtnStyle(added, '#f0fdf4', '#bbf7d0')}
                        title="Append this message to the editor document"
                    >
                        {added ? <Check size={12} color="#16a34a" /> : <FilePlus size={12} />}
                        {added ? 'Added' : 'Add to editor'}
                    </button>
                    {!isBaseline && (
                        <button
                            onClick={() => actions.toggleTarget(msg.id)}
                            style={actionBtnStyle(isTarget, '#eff6ff', '#bfdbfe')}
                            title="Use this message as the target for the next scaffold"
                        >
                            <Crosshair size={12} color={isTarget ? '#2563eb' : undefined} />
                            {isTarget ? 'Target' : 'Use as target'}
                        </button>
                    )}
                    {!isBaseline && synthesizeSelecting && (
                        <button
                            className={tourHighlight && !synthSelected ? 'tour-pulse' : undefined}
                            onClick={() => actions.toggleSynthSource(msg)}
                            style={{
                                display: 'flex', alignItems: 'center', gap: '4px',
                                background: 'none', borderRadius: '4px', padding: '4px 8px',
                                fontSize: '11px', cursor: 'pointer', transition: 'all 0.2s',
                                border: `1px solid ${synthSelected || tourHighlight ? '#f9a8d4' : '#e2e8f0'}`,
                                backgroundColor: synthSelected || tourHighlight ? '#fdf2f8' : 'transparent',
                                color: synthSelected || tourHighlight ? '#db2777' : '#64748b',
                            }}
                            title="Select this message as a synthesize source"
                        >
                            <Check size={12} color={synthSelected ? '#db2777' : undefined} />
                            {synthSelected ? 'Selected' : 'Select to synthesize'}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
});
