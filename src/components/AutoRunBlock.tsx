import { memo, useState, type CSSProperties } from 'react';
import ReactMarkdown from 'react-markdown';
import { ChevronRight, Loader2, Square } from 'lucide-react';
import type { AutoAnswer, AutoBrief, AutoChoice, AutoRun, AutoStep } from '../autoRun';
import type { RefEntry } from '../types';
import { skillByKey } from '../skills';
import { transformCitationsToMarkdownLinks } from '../utils';
import { MD_COMPONENTS, REMARK_PLUGINS, normalizeChatMarkdown } from './ChatMessageItem';

interface Props {
    run: AutoRun;
    sessionRefs: RefEntry[];
    /** The run is in progress on this page. A saved run that was cut off by leaving
        the page still says 'running' but is not live. */
    live: boolean;
    /** Keep the AI's verdict on the final idea back until the user has given theirs. */
    hideVerdict: boolean;
    onStop?: () => void;
    /** Guided mode: the user's answer to the pick the run is waiting for. */
    onAnswer?: (answer: AutoAnswer) => void;
    /** The reader opened a step: stop scrolling along with the run. */
    onInspect?: () => void;
}

const noop = () => {};

function outcome(run: AutoRun, live: boolean, hideVerdict: boolean): string {
    if (live) return run.activity || 'Working…';
    if (hideVerdict && run.status === 'done') return 'Finished';
    const weak = run.weakOn?.length ? `Still weak on ${run.weakOn.join(', ').toLowerCase()}` : '';
    switch (run.status) {
        case 'done': return weak || 'Meets all criteria';
        case 'stopped': return 'Stopped';
        case 'failed': return 'Ended early because a step failed';
        default: return 'Interrupted';
    }
}

/** The pick a guided run is waiting for. */
function ChoicePanel({ choice, onAnswer }: { choice: AutoChoice; onAnswer: (answer: AutoAnswer) => void }) {
    const { options, own, multiple } = choice;
    // Preselected without a suggestion means "everything, minus what the user removes".
    const [picked, setPicked] = useState<number[]>(() => (choice.preselect ? options.map((_, i) => i) : []));
    const [text, setText] = useState(own?.initial ?? '');
    const written = text.trim();
    // Options the user added, and the one still being typed.
    const [added, setAdded] = useState<string[]>([]);
    const [draft, setDraft] = useState('');
    const ready = !!written || picked.length > 0 || added.length > 0 || !!draft.trim();
    /** The picks with the typed text taken in. Commas separate several; one that is
        already listed is ticked instead of added twice. */
    const withDraft = () => {
        const indexes = [...picked];
        const mine = [...added];
        const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
        for (const name of draft.split(',').map(s => s.trim()).filter(Boolean)) {
            const listed = options.findIndex(o => same(o.text, name));
            if (listed >= 0) { if (!indexes.includes(listed)) indexes.push(listed); }
            else if (!mine.some(m => same(m, name))) mine.push(name);
        }
        return { indexes: indexes.sort((a, b) => a - b), added: mine };
    };
    const addDraft = () => {
        const next = withDraft();
        setPicked(next.indexes);
        setAdded(next.added);
        setDraft('');
    };
    const pick = (i: number) => {
        if (multiple) { setPicked(cur => (cur.includes(i) ? cur.filter(x => x !== i) : [...cur, i].sort((a, b) => a - b))); return; }
        setPicked([i]);
        setText('');
    };
    // Several options per source (Decompose): name each source once.
    const groups: { tag: string; items: number[] }[] = [];
    options.forEach((o, i) => {
        const group = groups.find(g => g.tag === (o.tag || ''));
        if (group) group.items.push(i);
        else groups.push({ tag: o.tag || '', items: [i] });
    });
    const grouped = multiple && groups.length < options.length && groups.every(g => g.tag);
    const option = (i: number, showTag: boolean) => (
        <label key={i} className={`auto-option${picked.includes(i) ? ' is-picked' : ''}`}>
            <input type={multiple ? 'checkbox' : 'radio'} name={choice.id} checked={picked.includes(i)} onChange={() => pick(i)} />
            <span>
                {showTag && options[i].tag && <strong>{options[i].tag}</strong>} {options[i].text}
                {choice.suggested.includes(i) && <em className="auto-suggested">Suggested</em>}
            </span>
        </label>
    );
    return (
        <form
            className="auto-choice"
            onSubmit={e => { e.preventDefault(); if (ready) onAnswer(written ? { indexes: [], text: written } : withDraft()); }}
        >
            <fieldset>
                <legend>{choice.question}{multiple && ' Pick any that fit.'}</legend>
                {grouped ? groups.map(g => (
                    <div key={g.tag} className="auto-option-group" role="group" aria-label={g.tag}>
                        <strong>{g.tag}</strong>
                        <div>{g.items.map(i => option(i, false))}</div>
                    </div>
                )) : options.map((_, i) => option(i, true))}
                {choice.add && (
                    <>
                        {added.length > 0 && (
                            <div className="auto-option-group" role="group" aria-label="Your own">
                                <strong>Your own</strong>
                                <div>
                                    {added.map(name => (
                                        <label key={name} className="auto-option is-picked" title="Untick to remove">
                                            <input type="checkbox" checked onChange={() => setAdded(cur => cur.filter(x => x !== name))} />
                                            <span>{name}</span>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        )}
                        <div className="auto-add">
                            <input
                                className="auto-own"
                                value={draft}
                                onChange={e => setDraft(e.target.value)}
                                // Enter adds; it never continues the run by accident.
                                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addDraft(); } }}
                                placeholder={choice.add}
                                aria-label={choice.add}
                            />
                            <button type="button" onClick={addDraft} disabled={!draft.trim()}>Add</button>
                        </div>
                    </>
                )}
                {own && (
                    <input
                        className="auto-own"
                        value={text}
                        onChange={e => { setText(e.target.value); if (e.target.value.trim()) setPicked([]); }}
                        placeholder={own.placeholder}
                        aria-label={own.placeholder}
                    />
                )}
            </fieldset>
            <div className="auto-choice-actions">
                <button type="submit" className="auto-continue" disabled={!ready}>Continue</button>
                <button type="button" className="auto-handover" onClick={() => onAnswer('auto')}>Decide the rest for me</button>
            </div>
        </form>
    );
}

function Step({ step, live, choice, sessionRefs, onAnswer, onInspect }: {
    step: AutoStep; live: boolean; choice?: AutoChoice; sessionRefs: RefEntry[]; onAnswer: (answer: AutoAnswer) => void; onInspect: () => void;
}) {
    const [open, setOpen] = useState(false);
    const skill = skillByKey[step.move];
    const running = live && step.status === 'running';
    const unfinished = !running && step.status !== 'done';
    return (
        <li className={`auto-step${open ? ' is-open' : ''}`} style={{ '--accent': skill.color } as CSSProperties}>
            <button
                type="button"
                className="auto-step-head"
                onClick={() => { onInspect(); setOpen(v => !v); }}
                disabled={!step.markdown}
                aria-expanded={step.markdown ? open : undefined}
                title={step.summary || undefined}
            >
                <span className="auto-step-label">{skill.label}</span>
                <span className="auto-step-summary">{step.summary}</span>
                {unfinished && <span className="auto-step-note">not finished</span>}
                {choice ? null : running ? <Loader2 size={13} className="spin" /> : step.markdown && <ChevronRight size={14} className="auto-chevron" />}
            </button>
            {choice && <ChoicePanel key={choice.id} choice={choice} onAnswer={onAnswer} />}
            {open && step.markdown && (
                <div className="auto-step-body chat-step-body">
                    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MD_COMPONENTS}>
                        {normalizeChatMarkdown(transformCitationsToMarkdownLinks(step.markdown, sessionRefs))}
                    </ReactMarkdown>
                </div>
            )}
        </li>
    );
}

/** Which idea the run is developing; opens to its full text. */
function Brief({ brief, onInspect }: { brief: AutoBrief; onInspect: () => void }) {
    const [open, setOpen] = useState(false);
    const summary = [brief.title || brief.idea, brief.direction].filter(Boolean).join(' · ');
    return (
        <li className={`auto-step${open ? ' is-open' : ''}`} style={{ '--accent': '#94a3b8' } as CSSProperties}>
            <button type="button" className="auto-step-head" onClick={() => { onInspect(); setOpen(v => !v); }} aria-expanded={open} title={summary}>
                <span className="auto-step-label">Idea</span>
                <span className="auto-step-summary">{summary}</span>
                <ChevronRight size={14} className="auto-chevron" />
            </button>
            {open && <div className="auto-step-body auto-brief">{brief.idea}</div>}
        </li>
    );
}

/** An auto run in the chat: a light cascade of steps (run → move → result), each
    collapsed to one line until it is opened. */
export const AutoRunBlock = memo(function AutoRunBlock({ run, sessionRefs, live, hideVerdict, onStop, onAnswer = noop, onInspect = noop }: Props) {
    const [open, setOpen] = useState(true);
    return (
        <div className="auto-run">
            <div className="auto-run-head">
                <button type="button" className="auto-run-toggle" onClick={() => { onInspect(); setOpen(v => !v); }} aria-expanded={open}>
                    <ChevronRight size={14} className={`auto-chevron${open ? ' is-open' : ''}`} />
                    <span className="auto-run-title">{run.mode === 'guided' ? 'Guided' : 'Auto'}</span>
                    {live && !run.pending && <span className="chat-status-pulse" />}
                    <span className="auto-run-outcome" role="status">{outcome(run, live, hideVerdict)}</span>
                </button>
                {live && (
                    <button type="button" className="auto-run-stop" onClick={onStop}><Square size={10} /> Stop</button>
                )}
            </div>
            {open && (run.brief || run.steps.length > 0) && (
                <ol className="auto-steps">
                    {run.brief && <Brief brief={run.brief} onInspect={onInspect} />}
                    {run.steps.map(s => (
                        <Step
                            key={s.id}
                            step={hideVerdict && s.id === run.verdictStep ? { ...s, summary: 'Result shown after your evaluation', markdown: undefined } : s}
                            live={live}
                            choice={live && run.pending?.stepId === s.id ? run.pending : undefined}
                            sessionRefs={sessionRefs}
                            onAnswer={onAnswer}
                            onInspect={onInspect}
                        />
                    ))}
                </ol>
            )}
        </div>
    );
});
