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
    /** Auto mode's row, listed after the scaffolds (its index is `flatSkills.length`). */
    onPickAuto?: () => void;
    /** The plain writing request's row, listed before the scaffolds (editor only).
        `text` is the request typed so far. */
    ask?: { active: boolean; text: string; onHighlight: () => void; onPick: () => void };
}

export function ScaffoldPickerMenu({ flatSkills, highlightIndex, onHighlight, onPick, filter, onPickAuto, ask }: ScaffoldPickerMenuProps) {
    return (
        <div className="slash-menu">
            <div className="slash-menu-hint">{ask ? 'Pick a scaffold, or type what you want written' : 'Pick a scaffold'} — ↑↓ to navigate, Enter to select, Esc to close</div>
            {ask && (
                <div className="slash-menu-group">
                    <button
                        className={`slash-menu-item${ask.active ? ' active' : ''}`}
                        style={{ '--fn-color': '#94a3b8' } as CSSProperties}
                        onMouseEnter={ask.onHighlight}
                        onClick={ask.onPick}
                    >
                        <span className="slash-menu-dot" />
                        <span className="slash-menu-label">Ask AI</span>
                        <span className="slash-menu-desc">{ask.text || 'Get text written for you, without a scaffold.'}</span>
                    </button>
                </div>
            )}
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
            {onPickAuto && (
                <div className="slash-menu-group">
                    <div className="slash-menu-group-label">Automatic</div>
                    <button
                        className={`slash-menu-item${highlightIndex === flatSkills.length ? ' active' : ''}`}
                        style={{ '--fn-color': '#64748b' } as CSSProperties}
                        onMouseEnter={() => onHighlight(flatSkills.length)}
                        onClick={onPickAuto}
                    >
                        <span className="slash-menu-dot" />
                        <span className="slash-menu-label">Auto</span>
                        <span className="slash-menu-desc">Let the AI run the moves until the idea holds up, with or without your picks.</span>
                    </button>
                </div>
            )}
            {flatSkills.length === 0 && !onPickAuto && !ask && <div className="slash-menu-empty">No scaffold matches “{filter}”.</div>}
        </div>
    );
}
