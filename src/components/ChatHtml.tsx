import { useMemo } from 'react';
import { MermaidDiagram } from '../tiptap/MermaidDiagram';

/**
 * Renders a pre-built HTML string (e.g. a scaffold result body) into the chat,
 * turning any `<div data-type="mermaid" data-source="…">` placeholder emitted by
 * markdownToHtml into a live, interactive {@link MermaidDiagram}. Every other
 * top-level node is passed through unchanged via dangerouslySetInnerHTML so
 * existing markup (citation links, tables, headings, …) behaves exactly as before.
 */
export function ChatHtml({ html, className }: { html: string; className?: string }) {
    const parts = useMemo(() => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return Array.from(doc.body.childNodes).map((node, i) => {
            if (
                node.nodeType === Node.ELEMENT_NODE &&
                (node as Element).getAttribute('data-type') === 'mermaid'
            ) {
                // The browser has already decoded the &#10;/entity encoding that
                // markdownToHtml applied, matching MermaidExtension's parseHTML.
                const source = (node as Element).getAttribute('data-source') || '';
                return (
                    <div key={i} className="mermaid-node">
                        <MermaidDiagram source={source} />
                    </div>
                );
            }
            const outer = node.nodeType === Node.ELEMENT_NODE
                ? (node as Element).outerHTML
                : (node.textContent ?? '');
            if (!outer.trim()) return null;
            return <div key={i} dangerouslySetInnerHTML={{ __html: outer }} />;
        });
    }, [html]);

    return <div className={className}>{parts}</div>;
}
