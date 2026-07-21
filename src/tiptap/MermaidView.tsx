import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { MermaidDiagram } from './MermaidDiagram';

/**
 * TipTap NodeView wrapper around the shared {@link MermaidDiagram} viewer. Binds
 * the diagram source and persisted height to node attrs and wires the editor-only
 * delete affordance. The rendering/zoom/pan/resize logic lives in MermaidDiagram
 * so the chat surface can reuse it.
 */
export function MermaidView({ node, deleteNode, updateAttributes }: NodeViewProps) {
    return (
        <NodeViewWrapper className="mermaid-node" contentEditable={false}>
            <MermaidDiagram
                source={node.attrs.source || ''}
                height={node.attrs.height ?? undefined}
                onHeightChange={height => updateAttributes({ height })}
                onDelete={() => deleteNode()}
            />
        </NodeViewWrapper>
    );
}
