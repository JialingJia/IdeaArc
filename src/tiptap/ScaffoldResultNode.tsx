import { useMemo, type CSSProperties } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { Check, X } from 'lucide-react';
import type { AutoRun } from '../autoRun';
import { AutoEvaluation } from '../components/AutoEvaluation';
import { AutoRunBlock } from '../components/AutoRunBlock';
import { skillByKey } from '../skills';
import type { FunctionType, RefEntry } from '../types';

export type ResultDecision = 'kept' | 'discarded';

/** An auto run stored with its final idea, until the idea is kept or discarded. */
export interface AutoResult { run: AutoRun; refs: RefEntry[]; aiWeakOn: string[] | null }

export function readAutoResult(attrs: Record<string, any>): AutoResult | null {
    if (!attrs.auto) return null;
    try { return JSON.parse(attrs.auto); } catch { return null; }
}

export interface ScaffoldResultAttrs {
    resultId: string;
    /** The scaffold, 'auto' for auto mode, or 'ask' for a plain writing request. */
    functionType: FunctionType | 'auto' | 'ask';
    /** What the user picked or typed for this run, shown next to the skill's name. */
    summary: string;
    /** Papers this result added to the document's references (removed on Discard). */
    addedRefs: string[];
    auto?: AutoResult;
}

const HTML_ATTRS: Record<string, string> = {
    resultId: 'data-result-id',
    functionType: 'data-function-type',
    summary: 'data-summary',
    addedRefs: 'data-added-refs',
    auto: 'data-auto',
};

/** The HTML of an undecided result, as stored in the document. */
export function scaffoldResultHtml({ resultId, functionType, summary, addedRefs, auto }: ScaffoldResultAttrs, bodyHtml: string): string {
    const el = document.createElement('div');
    el.setAttribute('data-type', 'scaffold-result');
    el.setAttribute('data-result-id', resultId);
    el.setAttribute('data-function-type', functionType);
    el.setAttribute('data-summary', summary);
    el.setAttribute('data-added-refs', JSON.stringify(addedRefs));
    if (auto) el.setAttribute('data-auto', JSON.stringify(auto));
    // Body HTML comes from our own markdown renderer; the editor's schema filters it.
    return `${el.outerHTML.slice(0, -'</div>'.length)}${bodyHtml}</div>`;
}

/** An auto run's final idea: the steps on top, the evaluation with Keep/Discard below. */
function AutoResultView({ node, extension }: NodeViewProps) {
    const result = useMemo(() => readAutoResult(node.attrs), [node.attrs.auto]);
    return (
        <NodeViewWrapper className="scaffold-result is-auto">
            {result && (
                <div className="auto-result-steps" contentEditable={false}>
                    <AutoRunBlock run={result.run} sessionRefs={result.refs} live={false} hideVerdict />
                </div>
            )}
            <NodeViewContent className="scaffold-result-body" />
            <div className="auto-result-eval" contentEditable={false}>
                <AutoEvaluation
                    id={node.attrs.resultId}
                    aiWeakOn={result?.aiWeakOn ?? null}
                    onDecide={(decision, ratings) => extension.options.onDecide(node.attrs.resultId, decision, ratings)}
                />
            </div>
        </NodeViewWrapper>
    );
}

function ScaffoldResultView({ node, extension }: NodeViewProps) {
    const skill = skillByKey[node.attrs.functionType as FunctionType];
    const decide = (decision: ResultDecision) => extension.options.onDecide(node.attrs.resultId, decision);
    return (
        <NodeViewWrapper className="scaffold-result" style={{ '--accent': skill?.color ?? '#64748b' } as CSSProperties}>
            <div className="scaffold-result-head" contentEditable={false}>
                <span className="scaffold-result-label">{skill?.label ?? (node.attrs.functionType === 'ask' ? 'Ask AI' : 'Scaffold')}</span>
                {node.attrs.summary && <span className="scaffold-result-summary" title={node.attrs.summary}>{node.attrs.summary}</span>}
                <span className="scaffold-result-actions">
                    <button type="button" className="scaffold-result-keep" onClick={() => decide('kept')} title="Turn this into regular text">
                        <Check size={13} /> Keep
                    </button>
                    <button type="button" onClick={() => decide('discarded')} title="Remove this result">
                        <X size={13} /> Discard
                    </button>
                </span>
            </div>
            <NodeViewContent className="scaffold-result-body" />
        </NodeViewWrapper>
    );
}

/**
 * A scaffold's result waiting for the writer's decision: a labeled block in the
 * document with Keep and Discard. It is part of the document, so it survives a
 * reload and can be edited before it is kept.
 */
export const ScaffoldResultNode = Node.create<{ onDecide: (resultId: string, decision: ResultDecision, ratings?: Record<string, number>) => void }>({
    name: 'scaffoldResult',
    group: 'block',
    content: 'block+',
    isolating: true,
    defining: true,

    addOptions() {
        return { onDecide: () => {} };
    },
    addAttributes() {
        return Object.fromEntries(Object.entries(HTML_ATTRS).map(([key, name]) => [key, {
            default: '',
            parseHTML: (el: HTMLElement) => el.getAttribute(name) || '',
            renderHTML: (attrs: Record<string, any>) => ({ [name]: attrs[key] }),
        }]));
    },
    parseHTML() {
        return [{ tag: 'div[data-type="scaffold-result"]' }];
    },
    renderHTML({ HTMLAttributes }) {
        return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'scaffold-result' }), 0];
    },
    addNodeView() {
        return ReactNodeViewRenderer(props => (props.node.attrs.functionType === 'auto' ? <AutoResultView {...props} /> : <ScaffoldResultView {...props} />));
    },
});
