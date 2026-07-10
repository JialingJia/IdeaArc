import type { CSSProperties } from 'react';
import { ChevronUp, ChevronDown, X, Settings2, Check, Loader2 } from 'lucide-react';
import type { PlanStep } from '../types';
import { skillByKey } from '../skills';

// ---------------------------------------------------------------------------
// ChatPlanPreview — the human-in-the-loop approval gate rendered inline in the
// chat thread. Shows the planner's ordered scaffold sequence; the user can
// reorder, remove, and open Configure (which opens a floating modal on the right,
// owned by BaselineChat — not inline here, to keep this card light) before
// approving. Synthesize source references are re-validated on every reorder/remove
// so a step never cites a later one.
// ---------------------------------------------------------------------------

interface ChatPlanPreviewProps {
    steps: PlanStep[];
    onChange: (steps: PlanStep[]) => void;
    onConfigure: (stepId: string) => void;
    configuringId: string | null;
    onApprove: () => void;
    onCancel: () => void;
    isExecuting: boolean;
}

/** Drop any synthesize source id that no longer refers to an EARLIER step. */
function revalidate(steps: PlanStep[]): PlanStep[] {
    return steps.map((step, i) => {
        if (step.config.type !== 'synthesize') return step;
        const earlierIds = new Set(steps.slice(0, i).map(s => s.id));
        const kept = (step.config.selectedAnnotationIds || []).filter(id => earlierIds.has(id));
        if (kept.length === (step.config.selectedAnnotationIds || []).length) return step;
        return { ...step, config: { ...step.config, selectedAnnotationIds: kept } };
    });
}

/** Short human-readable summary of a step's current config. */
function configSummary(step: PlanStep): string {
    const c = step.config as any;
    switch (step.functionType) {
        case 'frame':
            return c.selectedIndex >= 0 && step.options?.[c.selectedIndex]
                ? `Framing: ${step.options[c.selectedIndex].type || `#${c.selectedIndex + 1}`}`
                : 'Pick a framing';
        case 'decompose':
            return c.selectedConcepts?.length ? `${c.selectedConcepts.length} concept(s)` : 'Pick concepts';
        case 'elaborate':
            return c.motivation ? `“${c.motivation.slice(0, 40)}${c.motivation.length > 40 ? '…' : ''}”` : 'Expand with detail';
        case 'critique':
            return c.freeformPrompt?.trim() ? 'Freeform focus' : `${(c.selectedSets || []).length || 0} framework(s)`;
        case 'synthesize':
            return `${(c.selectedAnnotationIds || []).length} source(s)`;
        case 'associate':
        case 'thinkOutsideBox':
            return c.seed ? `Seed: “${c.seed.slice(0, 30)}${c.seed.length > 30 ? '…' : ''}”` : 'Model chooses';
        default:
            return '';
    }
}

export function ChatPlanPreview({ steps, onChange, onConfigure, configuringId, onApprove, onCancel, isExecuting }: ChatPlanPreviewProps) {
    const move = (i: number, dir: -1 | 1) => {
        const j = i + dir;
        if (j < 0 || j >= steps.length) return;
        const next = [...steps];
        [next[i], next[j]] = [next[j], next[i]];
        onChange(revalidate(next));
    };
    const remove = (id: string) => {
        onChange(revalidate(steps.filter(s => s.id !== id)));
    };

    return (
        <div className="chat-plan-preview" style={wrap}>
            <div style={header}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>Proposed sequence · {steps.length} step{steps.length === 1 ? '' : 's'}</span>
                <span style={{ fontSize: 11, color: '#64748b' }}>Reorder, remove, or customize before running</span>
            </div>

            {steps.map((step, i) => {
                const skill = skillByKey[step.functionType];
                const active = configuringId === step.id;
                return (
                    <div key={step.id} style={{ ...stepRow, ...(active ? { borderColor: skill.color, boxShadow: `0 0 0 1px ${skill.color}` } : null) }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span style={{ ...orderNum, borderColor: skill.color }}>{i + 1}</span>
                            <span style={{ ...badge, background: skill.color } as CSSProperties}>{skill.label}</span>
                            <span style={{ fontSize: 12, color: '#475569', flex: 1 }}>{configSummary(step)}</span>
                            <div style={{ display: 'flex', gap: 2 }}>
                                <button style={iconBtn} disabled={i === 0 || isExecuting} onClick={() => move(i, -1)} title="Move up"><ChevronUp size={14} /></button>
                                <button style={iconBtn} disabled={i === steps.length - 1 || isExecuting} onClick={() => move(i, 1)} title="Move down"><ChevronDown size={14} /></button>
                                <button style={iconBtn} disabled={isExecuting} onClick={() => onConfigure(step.id)} title="Configure"><Settings2 size={14} color={active ? skill.color : undefined} /></button>
                                <button style={iconBtn} disabled={isExecuting} onClick={() => remove(step.id)} title="Remove step"><X size={14} /></button>
                            </div>
                        </div>
                        {step.rationale && <p style={rationale}>{step.rationale}</p>}
                    </div>
                );
            })}

            <div style={footer}>
                <button style={cancelBtn} onClick={onCancel} disabled={isExecuting}>Cancel</button>
                <button style={approveBtn} onClick={onApprove} disabled={isExecuting || steps.length === 0}>
                    {isExecuting ? <><Loader2 size={13} className="spin" /> Running…</> : <><Check size={13} /> Approve & run</>}
                </button>
            </div>
        </div>
    );
}

const wrap: CSSProperties = { border: '1px solid #cbd5e1', borderRadius: 10, background: '#f8fafc', padding: 12, margin: '4px 0', maxWidth: '95%' };
const header: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 10 };
const stepRow: CSSProperties = { background: 'white', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 10px', marginBottom: 6 };
const orderNum: CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, borderRadius: '50%', border: '2px solid', fontSize: 11, fontWeight: 600, flexShrink: 0 };
const badge: CSSProperties = { color: 'white', borderRadius: 4, padding: '1px 7px', fontSize: 11, fontWeight: 600, flexShrink: 0 };
const rationale: CSSProperties = { margin: '6px 0 0', fontSize: 12, color: '#64748b', lineHeight: 1.4 };
const iconBtn: CSSProperties = { display: 'flex', alignItems: 'center', background: 'none', border: '1px solid #e2e8f0', borderRadius: 4, padding: 3, cursor: 'pointer', color: '#64748b' };
const footer: CSSProperties = { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 };
const cancelBtn: CSSProperties = { background: 'none', border: '1px solid #cbd5e1', borderRadius: 6, padding: '6px 14px', fontSize: 12, cursor: 'pointer', color: '#475569' };
const approveBtn: CSSProperties = { display: 'flex', alignItems: 'center', gap: 5, background: '#3b82f6', color: 'white', border: 'none', borderRadius: 6, padding: '6px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer' };
