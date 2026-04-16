import type { RefEntry } from './types';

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
