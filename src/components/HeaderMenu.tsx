import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';

// The "more options" dropdown of the chat header and the editor toolbar. Choosing any item closes it, as do
// Escape and a click outside.
export function HeaderMenu({ children }: { children: ReactNode }) {
    const [open, setOpen] = useState(false);
    const wrapRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!open) return;
        const onDocClick = (e: MouseEvent) => {
            if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            setOpen(false);
            triggerRef.current?.focus();
        };
        document.addEventListener('mousedown', onDocClick);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('mousedown', onDocClick);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    return (
        <div className="header-menu" ref={wrapRef}>
            <button
                ref={triggerRef}
                type="button"
                className="session-btn header-menu-trigger"
                onClick={() => setOpen((v) => !v)}
                aria-expanded={open}
                aria-label="More options"
                title="More options"
            >
                <MoreHorizontal size={16} />
            </button>
            {open && (
                <div className="header-menu-list" onClick={() => setOpen(false)}>
                    {children}
                </div>
            )}
        </div>
    );
}

export function HeaderMenuItem({ icon, onClick, title, danger = false, children }: {
    icon?: ReactNode;
    onClick: () => void;
    title?: string;
    danger?: boolean;
    children: ReactNode;
}) {
    return (
        <button
            type="button"
            className={`header-menu-item${danger ? ' header-menu-item--danger' : ''}`}
            onClick={onClick}
            title={title}
        >
            <span className="header-menu-icon">{icon}</span>
            <span>{children}</span>
        </button>
    );
}
