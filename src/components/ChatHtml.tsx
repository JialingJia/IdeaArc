import { useEffect, useMemo, useState } from 'react';
import { MermaidDiagram } from '../tiptap/MermaidDiagram';

/**
 * Renders a pre-built HTML string (e.g. a scaffold result body) into the chat,
 * turning any `<div data-type="mermaid" data-source="…">` placeholder emitted by
 * markdownToHtml into a live, interactive {@link MermaidDiagram}. Every other
 * top-level node is passed through unchanged via dangerouslySetInnerHTML so
 * existing markup (citation links, tables, headings, …) behaves exactly as before.
 */
export function ChatHtml({ html, className, reveal = false, onRevealed }: {
    html: string;
    className?: string;
    /** Fade the top-level blocks in one by one (paragraph by paragraph) instead of all at once. */
    reveal?: boolean;
    onRevealed?: () => void;
}) {
    const { parts, weights } = useMemo(() => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const weights: number[] = [];
        const parts = Array.from(doc.body.childNodes).map((node, i) => {
            if (
                node.nodeType === Node.ELEMENT_NODE &&
                (node as Element).getAttribute('data-type') === 'mermaid'
            ) {
                // The browser has already decoded the &#10;/entity encoding that
                // markdownToHtml applied, matching MermaidExtension's parseHTML.
                const source = (node as Element).getAttribute('data-source') || '';
                weights.push(300);
                return { key: i, el: (
                    <div key={i} className="mermaid-node">
                        <MermaidDiagram source={source} />
                    </div>
                ) };
            }
            const outer = node.nodeType === Node.ELEMENT_NODE
                ? (node as Element).outerHTML
                : (node.textContent ?? '');
            if (!outer.trim()) return null;
            weights.push((node.textContent ?? '').trim().length);
            return { key: i, outer };
        }).filter((p): p is NonNullable<typeof p> => p !== null);
        return { parts, weights };
    }, [html]);

    const total = parts.length;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const [shown, setShown] = useState(reveal && !reduced ? 0 : total);

    // Reveal block by block. The pause after each block scales with its length (a
    // heading is quick, a long paragraph lingers), and the whole reveal is capped so a
    // very long result never takes more than a few seconds.
    useEffect(() => {
        if (!reveal || reduced || total === 0) { setShown(total); onRevealed?.(); return; }
        const raw = weights.map(w => 140 + Math.min(w, 300) * 0.9);
        const sum = raw.reduce((a, b) => a + b, 0);
        const k = sum > 5000 ? 5000 / sum : 1;
        let i = 0;
        let timer: ReturnType<typeof setTimeout>;
        const step = () => {
            i += 1;
            setShown(i);
            if (i < total) timer = setTimeout(step, raw[i - 1] * k);
            else onRevealed?.();
        };
        timer = setTimeout(step, 0);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [reveal, total]);

    return (
        <div className={className}>
            {parts.slice(0, shown).map(p => 'el' in p && p.el
                ? (reveal ? <div key={p.key} className="chat-reveal-block">{p.el}</div> : p.el)
                : <div key={p.key} className={reveal ? 'chat-reveal-block' : undefined} dangerouslySetInnerHTML={{ __html: (p as any).outer }} />)}
        </div>
    );
}
