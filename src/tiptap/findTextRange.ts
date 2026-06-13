import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

export interface TextRange {
    from: number;
    to: number;
}

/**
 * Locate a verbatim text query inside a ProseMirror document and return its
 * { from, to } position pair (or null if not found).
 *
 * Two-tier match:
 *   1. Exact match within a single text node (fast, handles the common case).
 *   2. Fallback: flatten the doc to plain text with a position map, find the
 *      query there, and map the offsets back to ProseMirror positions. This
 *      handles spans broken across inline marks (bold, citations, etc.).
 */
export function findTextRange(doc: ProseMirrorNode, query: string): TextRange | null {
    const needle = query.trim();
    if (!needle) return null;

    // Tier 1: single text node exact match
    let single: TextRange | null = null;
    doc.descendants((node, pos) => {
        if (single) return false;
        if (node.isText && node.text) {
            const idx = node.text.indexOf(needle);
            if (idx >= 0) {
                single = { from: pos + idx, to: pos + idx + needle.length };
                return false;
            }
        }
        return true;
    });
    if (single) return single;

    // Tier 2: flattened doc with position map
    let flat = '';
    const positions: number[] = []; // positions[i] = PM position of flat[i]
    doc.descendants((node, pos) => {
        if (node.isText && node.text) {
            for (let i = 0; i < node.text.length; i++) {
                flat += node.text[i];
                positions.push(pos + i);
            }
        }
        return true;
    });

    // Compare on whitespace-normalized text so spans crossing nodes still match.
    const normalize = (s: string) => s.replace(/\s+/g, ' ');
    const flatNorm = normalize(flat);
    const needleNorm = normalize(needle);
    const idx = flatNorm.indexOf(needleNorm);
    if (idx < 0) return null;

    // Map normalized index back to raw flat index by walking and counting.
    // Build a map from normalized index -> raw index.
    const normToRaw: number[] = [];
    let prevSpace = false;
    for (let i = 0; i < flat.length; i++) {
        const isSpace = /\s/.test(flat[i]);
        if (isSpace) {
            if (!prevSpace) normToRaw.push(i);
            prevSpace = true;
        } else {
            normToRaw.push(i);
            prevSpace = false;
        }
    }

    if (idx >= 0) {
        const rawStart = normToRaw[idx];
        const rawEndExclusive = idx + needleNorm.length <= normToRaw.length
            ? (normToRaw[idx + needleNorm.length - 1] ?? flat.length - 1)
            : flat.length - 1;

        const from = positions[rawStart];
        const to = positions[rawEndExclusive] + 1;
        if (from !== undefined && to !== undefined) return { from, to };
    }

    // Tier 3: whitespace-INSENSITIVE match. Spans copied from a server-side text
    // rendering (e.g. the autonomous pipeline controller targeting generated text)
    // can differ from the editor's text by spaces introduced around inline marks —
    // e.g. "<strong>Heuristic processing</strong>: ..." becomes "Heuristic processing : ..."
    // when tags are stripped to spaces, which whitespace-collapse alone won't reconcile.
    // Comparing with all whitespace removed makes anchoring resilient to that.
    const stripped: string[] = [];
    const noWsToRaw: number[] = []; // noWsToRaw[k] = raw flat index of the k-th non-space char
    for (let i = 0; i < flat.length; i++) {
        if (!/\s/.test(flat[i])) {
            stripped.push(flat[i]);
            noWsToRaw.push(i);
        }
    }
    const flatNoWs = stripped.join('');
    const needleNoWs = needle.replace(/\s/g, '');
    if (!needleNoWs) return null;
    const nIdx = flatNoWs.indexOf(needleNoWs);
    if (nIdx < 0) return null;
    const rawStart = noWsToRaw[nIdx];
    const rawEnd = noWsToRaw[nIdx + needleNoWs.length - 1];
    if (rawStart === undefined || rawEnd === undefined) return null;
    const from = positions[rawStart];
    const to = positions[rawEnd] + 1;
    if (from === undefined || to === undefined) return null;
    return { from, to };
}
