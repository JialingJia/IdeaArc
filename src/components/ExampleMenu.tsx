import { useEffect, useRef, useState } from 'react';
import { Lightbulb, ChevronDown } from 'lucide-react';
import { EXAMPLE_IDEAS, type ExampleIdea } from '../data/exampleIdeas';

// Shared "Example" dropdown used by both the editor toolbar and the chat header during
// the tool-learning phase. Lists the ready-made example ideas; selecting one hands it to
// the surface-specific loader via onSelect.
export function ExampleMenu({ onSelect }: { onSelect: (example: ExampleIdea) => void }) {
    const [open, setOpen] = useState(false);
    const wrapRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onDocClick = (e: MouseEvent) => {
            if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDocClick);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDocClick);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    return (
        <div className="example-menu" ref={wrapRef}>
            <button
                className="session-btn"
                onClick={() => setOpen((v) => !v)}
                title="Load an example research idea"
            >
                <Lightbulb size={14} /> Example <ChevronDown size={12} />
            </button>
            {open && (
                <div className="example-menu-list">
                    {EXAMPLE_IDEAS.map((e) => (
                        <button
                            key={e.title}
                            className="example-menu-item"
                            onClick={() => {
                                onSelect(e);
                                setOpen(false);
                            }}
                        >
                            {e.title}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
