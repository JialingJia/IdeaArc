import { Node, mergeAttributes } from '@tiptap/core';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { RotateCcw, Square, X } from 'lucide-react';
import type { AutoAnswer, AutoMode } from '../autoRun';
import { AutoRunBlock } from '../components/AutoRunBlock';
import { useAutoRuns } from '../store/useAutoRuns';

/** How a run works: auto mode's two ways, or 'ask' for a plain writing request. */
export type RunMode = AutoMode | 'ask';
export type AutoRunAction = 'stop' | 'retry' | 'remove' | { answer: AutoAnswer };

const HTML_ATTRS: Record<string, string> = {
    runId: 'data-auto-run',
    mode: 'data-mode',
    /** What the user typed, and the passage they highlighted, so the run can be started again. */
    request: 'data-request',
    target: 'data-target',
};

/** Document HTML with a run's block replaced, or null if the block isn't there. */
export function replaceAutoRunHtml(content: string, runId: string, html: string): string | null {
    const { body } = new DOMParser().parseFromString(content, 'text/html');
    const el = body.querySelector(`[data-auto-run="${runId}"]`);
    if (!el) return null;
    el.insertAdjacentHTML('beforebegin', html);
    el.remove();
    return body.innerHTML;
}

function AutoRunView({ node, extension }: NodeViewProps) {
    const { runId, mode, request } = node.attrs;
    const entry = useAutoRuns(s => s.runs[runId]);
    const live = !!entry?.live;
    const act = (action: AutoRunAction) => extension.options.onAction(runId, action);
    if (mode === 'ask') {
        const status = live ? entry.run.activity : { failed: 'Didn’t finish', stopped: 'Stopped' }[entry?.run.status as string] ?? 'Interrupted';
        return (
            <NodeViewWrapper className="auto-run-node" contentEditable={false}>
                <div className="auto-run">
                    <div className="auto-run-head">
                        <span className="auto-run-title">Ask AI</span>
                        {live && <span className="chat-status-pulse" />}
                        <span className="auto-run-outcome" role="status">{status}</span>
                        {live && <button type="button" className="auto-run-stop" onClick={() => act('stop')}><Square size={10} /> Stop</button>}
                    </div>
                    <div className="auto-run-ended">
                        <span title={request}>{request}</span>
                        {!live && <button type="button" onClick={() => act('retry')}><RotateCcw size={12} /> Run again</button>}
                        {!live && <button type="button" onClick={() => act('remove')}><X size={12} /> Remove</button>}
                    </div>
                </div>
            </NodeViewWrapper>
        );
    }
    return (
        <NodeViewWrapper className="auto-run-node" contentEditable={false}>
            <AutoRunBlock
                // Without an entry the page was reloaded during the run, which ended it.
                run={entry?.run ?? { status: 'running', mode, steps: [] }}
                sessionRefs={entry?.refs ?? []}
                live={live}
                hideVerdict={false}
                onStop={() => act('stop')}
                onAnswer={answer => act({ answer })}
            />
            {!live && (
                <div className="auto-run-ended">
                    {request && <span title={request}>{request}</span>}
                    <button type="button" onClick={() => act('retry')}><RotateCcw size={12} /> Run again</button>
                    <button type="button" onClick={() => act('remove')}><X size={12} /> Remove</button>
                </div>
            )}
        </NodeViewWrapper>
    );
}

/**
 * An auto run or a plain writing request in progress: a block that stands where it was
 * started and is replaced by its result. Being part of the document, it moves with the text written around
 * it, any number can run at once, and switching documents doesn't disturb it.
 */
export const AutoRunNode = Node.create<{ onAction: (runId: string, action: AutoRunAction) => void }>({
    name: 'autoRun',
    group: 'block',
    atom: true,

    addOptions() {
        return { onAction: () => {} };
    },
    addAttributes() {
        return Object.fromEntries(Object.entries(HTML_ATTRS).map(([key, name]) => [key, {
            default: '',
            parseHTML: (el: HTMLElement) => el.getAttribute(name) || '',
            renderHTML: (attrs: Record<string, any>) => ({ [name]: attrs[key] }),
        }]));
    },
    parseHTML() {
        return [{ tag: 'div[data-auto-run]' }];
    },
    renderHTML({ HTMLAttributes }) {
        return ['div', mergeAttributes(HTMLAttributes)];
    },
    addNodeView() {
        // The block handles its own clicks and typing; the writer's cursor stays put.
        return ReactNodeViewRenderer(AutoRunView, { stopEvent: () => true });
    },
    addProseMirrorPlugins() {
        // Backspace below the block selects it (a second one deletes it). Typing then
        // would replace it, which is too easy to do by accident while writing.
        const isSelected = (selection: unknown) => selection instanceof NodeSelection && selection.node.type.name === this.name;
        return [new Plugin({ props: { handleTextInput: view => isSelected(view.state.selection) } })];
    },
});
