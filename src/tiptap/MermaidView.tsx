import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { ZoomIn, ZoomOut, RotateCw, Maximize2, Trash2 } from 'lucide-react';
import mermaid from 'mermaid';

// Monotonic id so each render() call targets a unique element — mermaid requires
// a unique id per invocation or it throws on duplicate definitions.
let mermaidCounter = 0;

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

const DEFAULT_HEIGHT = 360;
const MIN_HEIGHT = 160;

/**
 * LLM-authored mermaid frequently puts unescaped characters inside node-label
 * brackets — most commonly double quotes (`B[User selects: "View ..."]`) and
 * parentheses — which the flowchart parser rejects. Wrap each label's contents
 * in quotes and neutralize interior quotes so these diagrams render instead of
 * falling back to raw source. Labels without risky characters are left as-is.
 */
function sanitizeMermaidSource(code: string): string {
    return code.replace(/(\w)\s*([[({])([^\])}]*?)([\])}])/g, (match, id, open, inner, close) => {
        if (!/["()]/.test(inner)) return match;
        let label = inner.trim();
        // Drop any quotes the author already wrapped the label in, then escape
        // interior double quotes (mermaid can't parse them even when wrapped).
        if (label.startsWith('"') && label.endsWith('"')) label = label.slice(1, -1);
        label = label.replace(/"/g, '’');
        return `${id}${open}"${label}"${close}`;
    });
}

/**
 * Renders a `mermaid` node's source into an SVG diagram with lightweight viewing
 * controls: zoom in/out, rotate, drag-to-pan, reset, and delete-from-editor. On
 * parse/render failure the raw source is shown verbatim in a <pre> so output is
 * never silently lost.
 */
export function MermaidView({ node, deleteNode, updateAttributes }: NodeViewProps) {
    const source: string = node.attrs.source || '';
    const containerRef = useRef<HTMLDivElement>(null);
    const [error, setError] = useState<string | null>(null);

    // View transform state.
    const [scale, setScale] = useState(1);
    const [rotation, setRotation] = useState(0);
    const [pan, setPan] = useState({ x: 0, y: 0 });
    const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);

    // Viewport height (drag-resizable, persisted to node attrs).
    const [height, setHeight] = useState<number>(node.attrs.height ?? DEFAULT_HEIGHT);
    const heightRef = useRef(height);
    heightRef.current = height;
    const resizeRef = useRef<{ startY: number; baseH: number } | null>(null);

    useEffect(() => {
        let cancelled = false;
        const code = source.trim();
        if (!code) { setError(null); return; }

        const id = `mermaid-svg-${mermaidCounter++}`;
        mermaid
            .render(id, sanitizeMermaidSource(code))
            .then(({ svg }) => {
                if (cancelled) return;
                setError(null);
                if (containerRef.current) containerRef.current.innerHTML = svg;
            })
            .catch((err: unknown) => {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : String(err));
                if (containerRef.current) containerRef.current.innerHTML = '';
            });

        return () => { cancelled = true; };
    }, [source]);

    const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
    const zoomIn = () => setScale(s => clampScale(s + 0.25));
    const zoomOut = () => setScale(s => clampScale(s - 0.25));
    const rotate = () => setRotation(r => (r + 90) % 360);
    const reset = () => { setScale(1); setRotation(0); setPan({ x: 0, y: 0 }); };

    const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        dragRef.current = { startX: e.clientX, startY: e.clientY, baseX: pan.x, baseY: pan.y };
    };
    const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
        const d = dragRef.current;
        if (!d) return;
        setPan({ x: d.baseX + (e.clientX - d.startX), y: d.baseY + (e.clientY - d.startY) });
    };
    const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
        dragRef.current = null;
        try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* noop */ }
    };

    const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        resizeRef.current = { startY: e.clientY, baseH: heightRef.current };
    };
    const onResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
        const r = resizeRef.current;
        if (!r) return;
        setHeight(Math.max(MIN_HEIGHT, Math.round(r.baseH + (e.clientY - r.startY))));
    };
    const onResizeUp = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (resizeRef.current) {
            resizeRef.current = null;
            updateAttributes({ height: heightRef.current });
        }
        try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* noop */ }
    };

    return (
        <NodeViewWrapper className="mermaid-node" contentEditable={false}>
            {error !== null ? (
                <pre className="mermaid-fallback" title={error}>{source}</pre>
            ) : (
                <>
                    <div className="mermaid-toolbar" contentEditable={false}>
                        <button type="button" onClick={zoomIn} title="Zoom in"><ZoomIn size={14} /></button>
                        <button type="button" onClick={zoomOut} title="Zoom out"><ZoomOut size={14} /></button>
                        <button type="button" onClick={rotate} title="Rotate 90°"><RotateCw size={14} /></button>
                        <button type="button" onClick={reset} title="Reset view"><Maximize2 size={14} /></button>
                        <span className="mermaid-toolbar-sep" />
                        <button type="button" className="danger" onClick={() => deleteNode()} title="Delete diagram"><Trash2 size={14} /></button>
                    </div>
                    <div
                        className={`mermaid-viewport${scale > 1 ? ' pannable' : ''}`}
                        style={{ height }}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                    >
                        <div
                            className="mermaid-stage"
                            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale}) rotate(${rotation}deg)` }}
                        >
                            <div className="mermaid-diagram" ref={containerRef} />
                        </div>
                    </div>
                    <div
                        className="mermaid-resize-handle"
                        contentEditable={false}
                        title="Drag to resize height"
                        onPointerDown={onResizeDown}
                        onPointerMove={onResizeMove}
                        onPointerUp={onResizeUp}
                    />
                </>
            )}
        </NodeViewWrapper>
    );
}
