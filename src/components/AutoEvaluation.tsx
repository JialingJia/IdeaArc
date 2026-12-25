import { useState } from 'react';
import { CRITIQUE_FRAMEWORKS } from '../types';
import { AUTO_CRITERIA_SET } from '../autoRun';

/** The user's verdict on an auto run's final idea. The AI's own verdict is stored with
    it but only shown once the user has decided, so it can't sway the ratings. */
export interface IdeaEvaluation {
    /** The auto-run message that produced the idea. */
    runId: string;
    /** Criteria the AI found unmet; null if it never checked this version. */
    aiWeakOn: string[] | null;
    decision?: 'kept' | 'discarded';
    /** 1–5 by criterion; unrated criteria are left out. */
    ratings?: Record<string, number>;
}

const CRITERIA = CRITIQUE_FRAMEWORKS.find(f => f.id === AUTO_CRITERIA_SET)?.metrics ?? [];
const SCALE = [1, 2, 3, 4, 5];

interface Props extends Pick<IdeaEvaluation, 'aiWeakOn' | 'decision' | 'ratings'> {
    id: string;
    ideaTitle?: string;
    /** Left out once the decision can no longer be changed here. */
    onDecide?: (decision: 'kept' | 'discarded', ratings: Record<string, number>) => void;
}

export function AutoEvaluation({ id, ideaTitle, aiWeakOn, decision, ratings = {}, onDecide }: Props) {
    const [draft, setDraft] = useState<Record<string, number>>({});

    if (!decision) {
        return (
            <div className="idea-eval" role="group" aria-label="Evaluate this idea">
                <div className="idea-eval-title">How strong is this idea? <span>1 is weak, 5 is strong</span></div>
                <div className="idea-eval-grid">
                    {CRITERIA.map(c => (
                        <fieldset key={c.name} title={c.description}>
                            <legend>{c.name}</legend>
                            {SCALE.map(n => (
                                <label key={n} className={draft[c.name] === n ? 'is-picked' : ''}>
                                    <input
                                        type="radio"
                                        name={`${id}-${c.name}`}
                                        checked={draft[c.name] === n}
                                        onChange={() => setDraft(d => ({ ...d, [c.name]: n }))}
                                        aria-label={`${c.name}: ${n} of 5`}
                                    />
                                    {n}
                                </label>
                            ))}
                        </fieldset>
                    ))}
                </div>
                <div className="idea-eval-actions">
                    <button type="button" className="idea-eval-keep" onClick={() => onDecide?.('kept', draft)}>Keep</button>
                    <button type="button" onClick={() => onDecide?.('discarded', draft)}>Discard</button>
                </div>
            </div>
        );
    }

    const kept = decision === 'kept';
    return (
        <div className="idea-eval" role="group" aria-label="Your evaluation of this idea">
            <div className="idea-eval-title">
                {kept ? 'Kept' : 'Discarded'}{!kept && <span className="idea-eval-name">{ideaTitle}</span>}
                {onDecide && (
                    <button type="button" className="idea-eval-change" onClick={() => onDecide(kept ? 'discarded' : 'kept', ratings)}>
                        {kept ? 'Discard instead' : 'Keep instead'}
                    </button>
                )}
            </div>
            <dl className="idea-eval-grid">
                {CRITERIA.map(c => (
                    <div key={c.name}>
                        <dt>{c.name}</dt>
                        <dd>
                            You: {ratings[c.name] ? `${ratings[c.name]}/5` : 'not rated'}
                            <span>AI: {!aiWeakOn ? 'not checked' : aiWeakOn.includes(c.name) ? 'weak' : 'meets it'}</span>
                        </dd>
                    </div>
                ))}
            </dl>
        </div>
    );
}
