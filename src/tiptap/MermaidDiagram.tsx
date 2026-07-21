import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ZoomIn, ZoomOut, RotateCw, Maximize2, Trash2 } from 'lucide-react';
import mermaid from 'mermaid';

// Initialize once at module load so any surface that renders a diagram (the
// document editor *or* the chat) gets a configured mermaid runtime, even when
// the editor is never mounted. mermaid.initialize is idempotent.
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });

// Monotonic id so each render() call targets a unique element — mermaid requires
// a unique id per invocation or it throws on duplicate definitions.
let mermaidCounter = 0;

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
// Fit-to-view may shrink further than the interactive zoom-out floor.
const FIT_MIN_SCALE = 0.05;

export const DEFAULT_MERMAID_HEIGHT = 360;
const MIN_HEIGHT = 160;

/**
 * LLM-authored mermaid frequently puts unescaped characters inside node-label
 * brackets — most commonly double quotes (`B[User selects: "View ..."]`) and
 * parentheses — which the flowchart parser rejects. Wrap each label's contents
 * in quotes and neutralize interior quotes so these diagrams render instead of
 * falling back to raw source. Labels without risky characters are left as-is.
 */
export function sanitizeMermaidSource(code: string): string {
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

interface MermaidDiagramProps {
    /** Mermaid source to render. */
    source: string;
    /** Initial viewport height in px. */
    height?: number;
    /** Called when the user drag-resizes the viewport (editor persists this). */
    onHeightChange?: (height: number) => void;
    /** When provided, shows a Delete button that invokes this (editor only). */
    onDelete?: () => void;
}

/**
 * Renders mermaid source into an SVG diagram with lightweight viewing controls:
 * zoom in/out, rotate, drag-to-pan, reset, and (optionally) delete. On
 * parse/render failure the raw source is shown verbatim in a <pre> so output is
 * never silently lost. Presentational only — shared by the TipTap NodeView
 * (MermaidView) and the chat surface (BaselineChat).
 */
export function MermaidDiagram({ source, height, onHeightChange, onDelete }: MermaidDiagramProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const viewportRef = useRef<HTMLDivElement>(null);
    const [error, setError] = useState<string | null>(null);

    // View transform state.
    const [scale, setScale] = useState(1);
    const [rotation, setRotation] = useState(0);
    const [pan, setPan] = useState({ x: 0, y: 0 });
    const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);

    // Viewport height (drag-resizable, reported to parent via onHeightChange).
    const [viewHeight, setViewHeight] = useState<number>(height ?? DEFAULT_MERMAID_HEIGHT);
    const heightRef = useRef(viewHeight);
    heightRef.current = viewHeight;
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

    // Fit the whole diagram inside the current viewport. Uses the diagram's
    // untransformed layout size (offsetWidth/Height ignore the CSS transform)
    // against the viewport's available area (minus padding), then picks the
    // largest scale that fits both dimensions. Rotation/pan are reset so the
    // measurement is axis-aligned and the fit is centered.
    const fitView = () => {
        const viewport = viewportRef.current;
        const content = containerRef.current;
        setRotation(0);
        setPan({ x: 0, y: 0 });
        if (!viewport || !content) { setScale(1); return; }
        const vpStyle = getComputedStyle(viewport);
        const padX = parseFloat(vpStyle.paddingLeft) + parseFloat(vpStyle.paddingRight);
        const padY = parseFloat(vpStyle.paddingTop) + parseFloat(vpStyle.paddingBottom);
        const availW = viewport.clientWidth - padX;
        const availH = viewport.clientHeight - padY;
        // offsetWidth/Height are the pre-transform layout box, so divide out
        // nothing — they already reflect the natural (scale-1) footprint.
        const naturalW = content.offsetWidth;
        const naturalH = content.offsetHeight;
        if (!naturalW || !naturalH || availW <= 0 || availH <= 0) { setScale(1); return; }
        // Fit is allowed to shrink below the interactive MIN_SCALE so a tall/wide
        // diagram can be reduced enough to sit entirely inside the viewport; only
        // a tiny floor and MAX_SCALE bound it.
        const raw = Math.min(availW / naturalW, availH / naturalH);
        setScale(Math.max(FIT_MIN_SCALE, Math.min(MAX_SCALE, raw)));
    };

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
        setViewHeight(Math.max(MIN_HEIGHT, Math.round(r.baseH + (e.clientY - r.startY))));
    };
    const onResizeUp = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (resizeRef.current) {
            resizeRef.current = null;
            onHeightChange?.(heightRef.current);
        }
        try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* noop */ }
    };

    if (error !== null) {
        return <pre className="mermaid-fallback" title={error}>{source}</pre>;
    }

    return (
        <>
            <div className="mermaid-toolbar" contentEditable={false}>
                <button type="button" onClick={zoomIn} title="Zoom in"><ZoomIn size={14} /></button>
                <button type="button" onClick={zoomOut} title="Zoom out"><ZoomOut size={14} /></button>
                <button type="button" onClick={rotate} title="Rotate 90°"><RotateCw size={14} /></button>
                <button type="button" onClick={fitView} title="Fit to view"><Maximize2 size={14} /></button>
                {onDelete && (
                    <>
                        <span className="mermaid-toolbar-sep" />
                        <button type="button" className="danger" onClick={onDelete} title="Delete diagram"><Trash2 size={14} /></button>
                    </>
                )}
            </div>
            <div
                ref={viewportRef}
                className={`mermaid-viewport${scale > 1 ? ' pannable' : ''}`}
                style={{ height: viewHeight }}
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
    );
}
