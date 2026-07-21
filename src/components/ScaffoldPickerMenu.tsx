import type { CSSProperties } from 'react';
import type { FunctionType } from '../types';
import type { Skill } from '../skills';
import { DIVERGENT_SKILLS, CONVERGENT_SKILLS, GROUP_LABELS } from '../skills';

// ---------------------------------------------------------------------------
// ScaffoldPickerMenu — the shared "/" scaffold-selection modal: the 7 scaffolds
// grouped divergent/convergent, each with its one-line description, keyboard-
// navigable. Presentational only — the parent owns the open/highlight/filter
// state and the keydown handling (Arrows/Enter/Esc), since those keys originate
// in the composer textarea. Used by BOTH the chips composer (pick → armSkill →
// config panel) and the slash composer (pick → breadcrumb flow).
// ---------------------------------------------------------------------------
export interface ScaffoldPickerMenuProps {
    /** Skills in flat visual order (already filtered) — index aligns with
        `highlightIndex` for keyboard navigation. */
    flatSkills: Skill[];
    highlightIndex: number;
    onHighlight: (index: number) => void;
    onPick: (key: FunctionType) => void;
    /** Current text filter (for the empty-state message). */
    filter?: string;
}

export function ScaffoldPickerMenu({ flatSkills, highlightIndex, onHighlight, onPick, filter }: ScaffoldPickerMenuProps) {
    return (
        <div className="slash-menu">
            <div className="slash-menu-hint">Pick a scaffold — ↑↓ to navigate, Enter to select, Esc to close</div>
            {[{ label: GROUP_LABELS.divergent, skills: DIVERGENT_SKILLS }, { label: GROUP_LABELS.convergent, skills: CONVERGENT_SKILLS }].map(group => {
                const rows = group.skills.filter(s => flatSkills.includes(s));
                if (!rows.length) return null;
                return (
                    <div key={group.label} className="slash-menu-group">
                        <div className="slash-menu-group-label">{group.label}</div>
                        {rows.map(s => {
                            const idx = flatSkills.indexOf(s);
                            return (
                                <button
                                    key={s.key}
                                    className={`slash-menu-item${idx === highlightIndex ? ' active' : ''}`}
                                    style={{ '--fn-color': s.color } as CSSProperties}
                                    onMouseEnter={() => onHighlight(idx)}
                                    onClick={() => onPick(s.key)}
                                >
                                    <span className="slash-menu-dot" />
                                    <span className="slash-menu-label">{s.label}</span>
                                    <span className="slash-menu-desc">{s.description}</span>
                                </button>
                            );
                        })}
                    </div>
                );
            })}
            {flatSkills.length === 0 && <div className="slash-menu-empty">No scaffold matches “{filter}”.</div>}
        </div>
    );
}
