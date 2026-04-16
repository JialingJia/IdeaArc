import { useEffect, useRef } from 'react';
import { BookOpen, ChevronUp, X } from 'lucide-react';
import { useUiStore } from '../store/useUiStore';
import { formatRefLine } from '../utils';

/**
 * Floating References Panel.
 *
 * Two modes:
 *  - Collapsed: a small pill at the bottom-left of the viewport.
 *  - Expanded : a card (still bottom-left anchored) listing all refs.
 *
 * Both modes are CSS overlays (`position: fixed`) so the main writing
 * area width is never affected.
 *
 * Clicking an `.inline-citation` inside any editor dispatches a
 * `refs:focus` CustomEvent carrying the paperId — this component
 * listens, expands itself, and highlights/scrolls the matching entry.
 */
export function ReferencesPanel() {
    const refs = useUiStore(s => s.activeReferences);
    const expanded = useUiStore(s => s.refsPanelExpanded);
    const highlightedId = useUiStore(s => s.refsPanelHighlightedPaperId);
    const setExpanded = useUiStore(s => s.setRefsPanelExpanded);
    const focusReference = useUiStore(s => s.focusReference);

    const listRef = useRef<HTMLOListElement | null>(null);

    useEffect(() => {
        const onFocus = (e: Event) => {
            const ce = e as CustomEvent<{ paperId: string }>;
            if (ce.detail?.paperId) focusReference(ce.detail.paperId);
        };
        window.addEventListener('refs:focus', onFocus);
        return () => window.removeEventListener('refs:focus', onFocus);
    }, [focusReference]);

    // Global click delegation for inline citations — a single listener at the
    // document level catches clicks anywhere in any editor instance.
    useEffect(() => {
        const onDocClick = (e: MouseEvent) => {
            const target = e.target as HTMLElement | null;
            if (!target || !target.closest) return;
            const cite = target.closest('cite.inline-citation') as HTMLElement | null;
            if (!cite) return;
            const pid = cite.getAttribute('data-paper-id');
            if (!pid) return;
            e.preventDefault();
            focusReference(pid);
        };
        document.addEventListener('click', onDocClick, true);
        return () => document.removeEventListener('click', onDocClick, true);
    }, [focusReference]);

    // Scroll highlighted entry into view when it changes and panel is open.
    useEffect(() => {
        if (!expanded || !highlightedId || !listRef.current) return;
        const el = listRef.current.querySelector<HTMLLIElement>(`li[data-paper-id="${cssEscape(highlightedId)}"]`);
        if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, [expanded, highlightedId, refs]);

    const count = refs?.length || 0;

    return (
        <div className={`refs-floating ${expanded ? 'expanded' : 'collapsed'}`}>
            {expanded ? (
                <>
                    <div className="refs-floating-header">
                        <div className="refs-floating-title">
                            <BookOpen size={15} />
                            <span>References ({count})</span>
                        </div>
                        <button
                            className="refs-floating-close"
                            onClick={() => setExpanded(false)}
                            title="Collapse"
                            aria-label="Collapse references panel"
                        >
                            <X size={14} />
                        </button>
                    </div>
                    {count === 0 ? (
                        <div style={{ padding: '16px', color: '#64748b', fontSize: 13 }}>
                            No references yet. Run an Elaborate / Reframe / Critique / Distill / Associate op — cited papers will appear here.
                        </div>
                    ) : (
                    <ol className="refs-floating-list" ref={listRef}>
                        {refs.map((r) => (
                            <li
                                key={r.paperId}
                                data-paper-id={r.paperId}
                                className={highlightedId === r.paperId ? 'is-highlighted' : ''}
                            >
                                <span className="refs-floating-text">{formatRefLine(r)}</span>
                                {r.url ? (
                                    <>
                                        {' '}
                                        <a href={r.url} target="_blank" rel="noopener noreferrer">{r.url}</a>
                                    </>
                                ) : null}
                            </li>
                        ))}
                    </ol>
                    )}
                </>
            ) : (
                <button
                    className="refs-floating-pill"
                    onClick={() => setExpanded(true)}
                    title={`Show ${count} reference${count === 1 ? '' : 's'}`}
                >
                    <BookOpen size={14} />
                    <span>References ({count})</span>
                    <ChevronUp size={14} />
                </button>
            )}
        </div>
    );
}

// Minimal CSS.escape polyfill for attribute selectors.
function cssEscape(val: string): string {
    if (typeof (window as any).CSS !== 'undefined' && (window as any).CSS.escape) {
        return (window as any).CSS.escape(val);
    }
    return val.replace(/["\\]/g, '\\$&');
}
