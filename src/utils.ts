import type { RefEntry } from './types';

/**
 * Converts a small subset of markdown used by AI text operations into HTML
 * so Tiptap (which only accepts HTML) renders it correctly.
 * Handles: **bold**, *italic*, ## headings, bullet lists, and paragraph breaks.
 */
export function markdownToHtml(md: string): string {
    return md
        .split('\n\n')
        .map(block => {
            // Pre-built HTML blocks — pass through unchanged
            if (block.startsWith('<')) return block;
            // Headings
            if (/^#{1,6}\s/.test(block)) {
                const level = block.match(/^(#{1,6})/)![1].length;
                const text = block
                    .replace(/^#{1,6}\s+/, '')
                    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
                    .replace(/\*(.*?)\*/g, '<em>$1</em>');
                return `<h${level}>${text}</h${level}>`;
            }
            // GFM pipe table: every non-empty line starts and ends with |
            const tableLines = block.split('\n').filter(l => l.trim());
            if (tableLines.length >= 2 && tableLines.every(l => l.trim().startsWith('|'))) {
                const parseRow = (line: string) =>
                    line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
                const isSeparator = (line: string) =>
                    /^\|[\s|:-]+\|$/.test(line.trim());
                const rows: string[][] = [];
                let headerRow: string[] | null = null;
                for (const line of tableLines) {
                    if (isSeparator(line)) continue;
                    const cells = parseRow(line);
                    if (headerRow === null) { headerRow = cells; }
                    else { rows.push(cells); }
                }
                if (!headerRow) return `<p>${block}</p>`;
                const ths = headerRow.map(h => `<th>${h}</th>`).join('');
                const trs = rows.map(r =>
                    `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`
                ).join('');
                return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
            }
            // Bullet list block — each line starting with "- " or "* "
            const lines = block.split('\n');
            if (lines.every(l => /^\s*[-*]\s/.test(l) || l.trim() === '')) {
                const items = lines
                    .filter(l => /^\s*[-*]\s/.test(l))
                    .map(l => {
                        const text = l.replace(/^\s*[-*]\s+/, '')
                            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
                            .replace(/\*(.*?)\*/g, '<em>$1</em>');
                        return `<li>${text}</li>`;
                    });
                return `<ul>${items.join('')}</ul>`;
            }
            // Normal paragraph — inline bold/italic, preserve single newlines as <br>
            const html = block
                .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
                .replace(/\*(.*?)\*/g, '<em>$1</em>')
                .replace(/\n/g, '<br>');
            return `<p>${html}</p>`;
        })
        .join('');
}

/**
 * Legacy helper — kept only so no build breaks during refactor; new code
 * should NOT call this. References are rendered in the floating panel
 * (see ReferencesPanel), not inline in the main document.
 */
export function buildRefsHtml(_refs: string): string {
    return '';
}

/**
 * Strip any legacy references block from incoming HTML so we never
 * display a References list in the main editor body.
 *
 * Covers:
 *  - <div class="refs-block">…</div>
 *  - Trailing **References:** / **Sources:** markdown sections plus
 *    the numbered `[N] Title...` lines that follow.
 *  - Bare trailing numbered `[N] Title...` lists (one or more lines).
 */
// Tag each top-level block of an HTML fragment with scaffold provenance
// attributes (data-scaffold-type / data-scaffold-id) so the trajectory
// annotation layer can show badges and group paragraphs by operation.
export function tagContent(html: string, scaffoldType: string, scaffoldId: string): string {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const blocks = doc.body.querySelectorAll(':scope > *');
    if (blocks.length === 0) return html;
    blocks.forEach(el => {
        el.setAttribute('data-scaffold-type', scaffoldType);
        el.setAttribute('data-scaffold-id', scaffoldId);
    });
    return doc.body.innerHTML;
}

export function stripLegacyRefsBlocks(html: string): string {
    if (!html) return html;
    let out = html;

    // 1. Remove refs-block divs (current buildRefsHtml output).
    out = out.replace(/<div class="refs-block">[\s\S]*?<\/div>/g, '');

    // 2. Remove trailing **References:** / **Sources:** sections that
    //    appear inside a <p> or on their own lines.
    out = out.replace(
        /<p>\s*\*\*(References|Sources)[:：]\*\*[\s\S]*?<\/p>\s*(<p>\s*\[\d+\][\s\S]*?<\/p>\s*)*/gi,
        ''
    );
    out = out.replace(
        /(?:\n|^)\*\*(References|Sources)[:：]\*\*[\s\S]*$/i,
        ''
    );

    // 3. Remove trailing numbered `[N] ...` reference lists (bare, no heading).
    out = out.replace(
        /(?:<p>\s*\[\d+\][^<]*<\/p>\s*){1,}$/g,
        ''
    );

    return out.trim();
}

/**
 * Strips [PAPER:id] tags from raw text. Useful for cleaning up text
 * before rendering it via ReactMarkdown in chat bubbles.
 */
export function stripCitationTags(text: string): string {
    if (!text) return text;
    return text.replace(/\s*\[PAPER:[^\]\s]+\]/g, '');
}

/**
 * Convert LLM output containing author-date citations with hidden
 * [PAPER:<id>] trailers into clickable inline <cite> marks.
 *
 *   Example input : "...caching (Smith et al., 2024)[PAPER:p_abc] adjusts..."
 *   Example output: "...caching <cite class=\"inline-citation\"
 *                    data-paper-id=\"p_abc\" role=\"button\"
 *                    tabindex=\"0\">(Smith et al., 2024)</cite> adjusts..."
 *
 * If a [PAPER:<id>] token has no matching entry in `refs`, the visible
 * author-date text is left as plain text (no mark) and the trailer is
 * stripped. Also strips any orphaned [PAPER:<id>] tokens.
 *
 * Legacy numeric `[N]` markers that follow a paragraph-ending refs block
 * are handled by stripLegacyRefsBlocks; this function leaves inline `[N]`
 * in body text untouched (not clickable, but not destructive).
 */
export function transformCitations(rawHtml: string, refs: RefEntry[]): string {
    if (!rawHtml) return rawHtml;
    const known = new Set((refs || []).map(r => r.paperId).filter(Boolean));

    // Match: optional visible text like "(Smith et al., 2024)" immediately
    // followed by [PAPER:<id>]. The visible-text group is optional so we
    // also clean up bare [PAPER:<id>] tokens.
    const re = /(\([^()\n]{1,200}?\))?\s*\[PAPER:([^\]\s]+)\]/g;

    return rawHtml.replace(re, (_match, visible: string | undefined, paperId: string) => {
        const pid = (paperId || '').trim();
        if (!pid) return visible || '';
        if (!known.has(pid)) {
            // Strip the trailer; keep visible text if present (degrades gracefully).
            return visible || '';
        }
        const safeVisible = visible ? visible : `(${pid})`;
        const safeId = pid.replace(/"/g, '&quot;');
        return `<cite class="inline-citation" data-paper-id="${safeId}" role="button" tabindex="0">${safeVisible}</cite>`;
    });
}

/**
 * Transforms [PAPER:<id>] citation markers in *plain markdown* text into
 * clickable markdown links for use with ReactMarkdown in chat bubbles.
 *
 * Unlike transformCitations (which produces HTML <cite> elements for Tiptap),
 * this function outputs plain markdown so ReactMarkdown can render it natively.
 *
 * Handles three LLM output styles:
 *   (a) "(Smith et al., 2024)[PAPER:id]"  → paren-wrapped visible text
 *   (b) "Smith et al., 2024[PAPER:id]"    → bare author-year (no parens)
 *   (c) "[PAPER:id]"                      → orphan tag, ID used as fallback label
 *
 * If the ref has no URL, the visible text is kept but the [PAPER:…] tag is
 * stripped. If the paperId is unknown, the tag is stripped silently.
 */
export function transformCitationsToMarkdownLinks(text: string, refs: RefEntry[]): string {
    if (!text) return text;
    const refMap = new Map<string, RefEntry>();
    for (const r of refs || []) {
        if (r && r.paperId) refMap.set(r.paperId, r);
    }

    const resolve = (visible: string | undefined, rawPid: string): string => {
        const pid = (rawPid || '').trim();
        if (!pid) return visible || '';
        const ref = refMap.get(pid);
        if (!ref) return visible || '';
        const label = visible ? visible.trim() : `(${pid})`;
        return ref.url ? `[${label}](${ref.url})` : label;
    };

    // Pass 1: "(Author, Year)[PAPER:id]" — parens-wrapped visible text
    let result = text.replace(
        /(\([^()\n]{1,200}?\))\s*\[PAPER:([^\]\s]+)\]/g,
        (_m, visible, pid) => resolve(visible, pid)
    );

    // Pass 2: "Author et al., YEAR[PAPER:id]" — bare author-year (no parens).
    // Anchored at a capital letter, non-greedy name chars, optional "et al.",
    // then ", YYYY" immediately before [PAPER:…].
    result = result.replace(
        /([A-Z][A-Za-z\s,&.]+?(?:\s+et\s+al\.?)?,\s*\d{4})\s*\[PAPER:([^\]\s]+)\]/g,
        (_m, visible, pid) => resolve(visible, pid)
    );

    // Pass 3: Orphan "[PAPER:id]" tokens with no preceding visible text.
    result = result.replace(
        /\[PAPER:([^\]\s]+)\]/g,
        (_m, pid) => resolve(undefined, pid)
    );

    return result;
}

/**
 * Filters a list of references to only include those whose paperId
 * appears in a data-paper-id attribute within the provided HTML content.
 */
export function filterCitedReferences(htmlContent: string, refs: RefEntry[]): RefEntry[] {
    if (!htmlContent || !refs || refs.length === 0) return [];
    const citedIds = new Set<string>();
    const re = /data-paper-id="([^"]+)"/g;
    let match;
    while ((match = re.exec(htmlContent)) !== null) {
        citedIds.add(match[1]);
    }
    return refs.filter(r => citedIds.has(r.paperId));
}

/**
 * Merge `incoming` refs into `existing`, deduping by paperId.
 * Order is stable: existing first, then new incoming entries in the order
 * they appear in `incoming`.
 */
export function mergeReferences(existing: RefEntry[] | undefined, incoming: RefEntry[] | undefined): RefEntry[] {
    const out: RefEntry[] = [];
    const seen = new Set<string>();
    for (const r of existing || []) {
        if (r && r.paperId && !seen.has(r.paperId)) {
            out.push(r);
            seen.add(r.paperId);
        }
    }
    for (const r of incoming || []) {
        if (r && r.paperId && !seen.has(r.paperId)) {
            out.push(r);
            seen.add(r.paperId);
        }
    }
    return out;
}

/**
 * Format a RefEntry as a human-readable citation line:
 *   "Smith, Jones (2024). Title. Venue. URL"
 */
export function formatRefLine(r: RefEntry): string {
    const authors = (r.authors || []).length ? (r.authors as string[]).join(', ') : 'Unknown';
    const year = r.year ? ` (${r.year})` : '';
    const title = r.title || 'Untitled';
    const venue = r.venue ? `. ${r.venue}` : '';
    return `${authors}${year}. ${title}${venue}`.trim();
}
