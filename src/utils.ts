import type { RefEntry } from './types';

/** Escape a string for safe use inside an HTML attribute value. */
function escapeAttr(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Convert inline markdown — bold, italic, and LaTeX math — to HTML.
 *
 * Math regions ($…$ and $$…$$) are stashed as placeholders first so that
 * LaTeX characters like * or _ are never mis-parsed as emphasis markers.
 * After bold/italic substitution the placeholders are restored as the
 * <span data-type="inlineMath"> nodes that @aarkue/tiptap-math-extension expects.
 */
function inlineToHtml(text: string): string {
    const stash: string[] = [];
    // Stash math spans — longest delimiter ($$) first to avoid partial matches
    let out = text.replace(/\$\$([\s\S]*?)\$\$|\$([^$\n]+?)\$/g, (_m, block, inline) => {
        const latex = (block ?? inline).trim();
        const display = block !== undefined ? 'yes' : 'no';
        stash.push(
            `<span data-type="inlineMath" data-latex="${escapeAttr(latex)}" data-evaluate="no" data-display="${display}"></span>`
        );
        return `\x00${stash.length - 1}\x00`;
    });
    // Safe to apply bold / italic now that math is protected
    out = out
        .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(.*?)\*/g, '<em>$1</em>');
    // Restore math nodes
    return out.replace(/\x00(\d+)\x00/g, (_, i) => stash[+i]);
}

const HEADING_RE = /^#{1,6}\s/;
const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_LINE_RE = /^\s*\|/;

type Segment = { kind: 'heading' | 'list' | 'table' | 'para'; lines: string[] };

/**
 * Split one blank-line-delimited block into runs of a single kind. Models often
 * omit the blank line after a heading or before a list; without this, the
 * heading swallows the whole section and list markers render as literal "- ".
 */
function splitMixedBlock(block: string): Segment[] {
    const segs: Segment[] = [];
    for (const line of block.split('\n')) {
        if (!line.trim()) continue;
        const prev = segs[segs.length - 1];
        let kind: Segment['kind'];
        if (HEADING_RE.test(line)) kind = 'heading';
        else if (LIST_ITEM_RE.test(line)) kind = 'list';
        else if (TABLE_LINE_RE.test(line)) kind = 'table';
        // An indented line right after a list item continues that item.
        else if (prev?.kind === 'list' && /^\s+\S/.test(line)) kind = 'list';
        else kind = 'para';
        if (prev && prev.kind === kind && kind !== 'heading') prev.lines.push(line);
        else segs.push({ kind, lines: [line] });
    }
    return segs;
}

/** Build (possibly nested, mixed ul/ol) lists from indented list lines. */
function renderList(lines: string[]): string {
    type Item = { indent: number; tag: 'ul' | 'ol'; text: string };
    const items: Item[] = [];
    for (const line of lines) {
        const m = line.match(LIST_ITEM_RE);
        if (m) {
            items.push({ indent: m[1].replace(/\t/g, '    ').length, tag: /\d/.test(m[2]) ? 'ol' : 'ul', text: m[3] });
        } else if (items.length) {
            items[items.length - 1].text += ' ' + line.trim();  // continuation line
        }
    }
    let html = '';
    // Stack of open lists, each with the indent of its items.
    const stack: { indent: number; tag: 'ul' | 'ol' }[] = [];
    for (const it of items) {
        while (stack.length && it.indent < stack[stack.length - 1].indent) {
            html += `</li></${stack.pop()!.tag}>`;
        }
        const top = stack[stack.length - 1];
        if (!top || it.indent > top.indent) {
            html += `<${it.tag}>`;            // open a (nested) list inside the current <li>
            stack.push({ indent: it.indent, tag: it.tag });
        } else if (top.tag !== it.tag) {
            html += `</li></${top.tag}><${it.tag}>`; // same level, list type changed
            top.tag = it.tag;
        } else {
            html += '</li>';
        }
        html += `<li>${inlineToHtml(it.text)}`;
    }
    while (stack.length) html += `</li></${stack.pop()!.tag}>`;
    return html;
}

function renderTable(tableLines: string[]): string {
    const parseRow = (line: string) =>
        line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    const isSeparator = (line: string) => /^\|[\s|:-]+\|$/.test(line.trim());
    const rows: string[][] = [];
    let headerRow: string[] | null = null;
    for (const line of tableLines) {
        if (isSeparator(line)) continue;
        const cells = parseRow(line);
        if (headerRow === null) headerRow = cells;
        else rows.push(cells);
    }
    if (!headerRow) return '';
    const ths = headerRow.map(h => `<th>${inlineToHtml(h)}</th>`).join('');
    const trs = rows.map(r => `<tr>${r.map(c => `<td>${inlineToHtml(c)}</td>`).join('')}</tr>`).join('');
    return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
}

function renderSegment(seg: Segment): string {
    switch (seg.kind) {
        case 'heading': {
            const line = seg.lines[0];
            const level = line.match(/^(#{1,6})/)![1].length;
            return `<h${level}>${inlineToHtml(line.replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, ''))}</h${level}>`;
        }
        case 'list':
            return renderList(seg.lines);
        case 'table':
            // A lone "|..." line is not a table; render it as text.
            return seg.lines.length >= 2 ? renderTable(seg.lines) : `<p>${inlineToHtml(seg.lines[0])}</p>`;
        default:
            // Paragraph — inline formatting, preserve single newlines as <br>
            return `<p>${inlineToHtml(seg.lines.join('\n')).replace(/\n/g, '<br>')}</p>`;
    }
}

/**
 * Converts a small subset of markdown used by AI text operations into HTML
 * so Tiptap (which only accepts HTML) renders it correctly.
 * Handles: **bold**, *italic*, $math$, $$math$$, ## headings,
 *          bullet lists, numbered lists, GFM pipe tables, and paragraph breaks.
 */
export function markdownToHtml(md: string): string {
    // Pre-pass: convert ```mermaid fenced blocks into single-line HTML so the
    // diagram source survives the \n\n block split and the <-passthrough below.
    // The source (which contains newlines) is escaped into a data attribute and
    // rendered by the MermaidExtension TipTap node.
    md = md.replace(
        // Tolerant fence match: ``` or ~~~, any case of "mermaid", optional
        // surrounding spaces/tabs and CRLF — models are inconsistent about these.
        /(?:```|~~~)[ \t]*mermaid[ \t]*\r?\n([\s\S]*?)(?:```|~~~)/gi,
        (_m, code) => {
            // Escape for attribute, then encode newlines as &#10; so the block
            // contains no literal \n (and thus no \n\n that the split would break
            // on). DOMParser decodes &#10; back to newlines when the node parses.
            const encoded = escapeAttr(code.trim()).replace(/\n/g, '&#10;');
            return `\n\n<div data-type="mermaid" data-source="${encoded}"></div>\n\n`;
        }
    );
    return md
        .split('\n\n')
        .map(block => {
            // Skip empty/whitespace blocks (e.g. from leading/trailing \n\n around
            // injected HTML) — otherwise they falsely match the list branches below
            // and emit an empty <ul></ul>, which ProseMirror rejects.
            if (!block.trim()) return '';
            // Pre-built HTML blocks — pass through unchanged
            if (block.startsWith('<')) return block;
            // Unfenced Mermaid block. Models sometimes omit the ``` fence and emit
            // a bare "mermaid" language line (or jump straight to the diagram
            // keyword), which would otherwise render as a literal-text paragraph.
            // Trigger on a leading "mermaid" line, or on an unambiguous diagram
            // keyword (excluding English-word keywords like graph/pie/journey to
            // avoid misreading prose). Fenced blocks are already handled above.
            {
                const bare = block.trim().replace(/^mermaid[ \t]*\r?\n/i, '');
                const hadMermaidPrefix = bare !== block.trim();
                const keyword = /^(flowchart|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|mindmap|quadrantChart|gitGraph)\b/i;
                const ambiguousKeyword = /^(graph|pie|journey|timeline)\b/i;
                if (keyword.test(bare) || (hadMermaidPrefix && ambiguousKeyword.test(bare))) {
                    const encoded = escapeAttr(bare.trim()).replace(/\n/g, '&#10;');
                    return `<div data-type="mermaid" data-source="${encoded}"></div>`;
                }
            }
            // A block can mix kinds without a blank line between them (a heading
            // directly followed by text, a lead-in sentence directly followed by a
            // list). Split it into runs of one kind and render each run.
            return splitMixedBlock(block).map(renderSegment).join('');
        })
        // Merge adjacent same-type list blocks. The LLM often emits "loose"
        // lists (a blank line between items), which split('\n\n') turns into
        // one single-item <ul>/<ol> per item. Collapse those back into one
        // list so loose and tight lists render identically.
        .reduce<string[]>((acc, html) => {
            const prev = acc[acc.length - 1];
            const mergeTag = (tag: 'ul' | 'ol') =>
                prev?.endsWith(`</${tag}>`) && html.startsWith(`<${tag}>`);
            if (mergeTag('ul') || mergeTag('ol')) {
                const tag = html.slice(1, 3) as 'ul' | 'ol';
                acc[acc.length - 1] =
                    prev.slice(0, -`</${tag}>`.length) + html.slice(`<${tag}>`.length);
            } else {
                acc.push(html);
            }
            return acc;
        }, [])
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
// Plain text of the document with superseded/collapsed blocks removed — i.e. the
// content currently VISIBLE in the editor. Used as background context for
// generation prompts so collapsed originals/references don't leak in.
export function visibleText(html: string): string {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('[data-superseded]').forEach(el => el.remove());
    return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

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
 * Remove hallucinated inline citations. Every real citation the model emits
 * carries a [PAPER:<id>] tag immediately after the author-date text (enforced by
 * the backend citation rules), so any "(Surname et al., 2024)" parenthetical
 * WITHOUT a following tag cannot be verified against a searched paper and is a
 * fabrication — we strip it rather than render an unlinkable, made-up source.
 * Also drops the "Cite as:" hint label the model sometimes copies verbatim from
 * a search_papers result.
 *
 * Must run BEFORE the tagged-citation transforms so the negative lookahead still
 * sees the raw "(...)[PAPER:id]" form and leaves genuine citations untouched.
 */
export function stripUntaggedCitations(text: string): string {
    if (!text) return text;
    // Protect content whose whitespace and parentheticals are STRUCTURAL, not
    // prose: mermaid sources encoded into data-source attributes (newlines are
    // &#10; entities but indentation is literal spaces) and raw fenced code
    // blocks. The tidy pass below collapses runs of spaces — which flattens a
    // mermaid mindmap's indentation hierarchy and breaks its parse — and the
    // untagged-parenthetical strip could eat node labels. Stash them behind
    // \x00 placeholders (same idiom as inlineToHtml) and restore at the end.
    const stash: string[] = [];
    const protect = (s: string) => `\x00${stash.push(s) - 1}\x00`;
    let out = text
        .replace(/data-source="[^"]*"/g, protect)
        .replace(/(```|~~~)[\s\S]*?\1/g, protect);
    // Leaked "Cite as:" prefix from the search-result hint format.
    out = out.replace(/\bCite as:\s*/gi, '');
    // Unwrap markdown emphasis around a TAGGED citation so "(Author, Year)[PAPER:id]"
    // stays contiguous. Models frequently bold the author-date, e.g.
    // "**(Smith, 2024)**[PAPER:id]". The stray markers between ')' and '[PAPER:'
    // otherwise defeat the untagged-citation guard just below (its negative
    // lookahead sees '**', not '[PAPER:', and strips the author name) and the
    // downstream citation transforms — leaving a bare "(paperId)" with no author.
    {
        const cite = String.raw`\([^()\n]{1,200}?\)`;
        const tag = String.raw`\s*\[PAPER:[^\]\s]+\]`;
        const emph = String.raw`(?:\*{1,3}|_{1,3})`;
        // **(Author, Year)**[PAPER:id]  and  (Author, Year)**[PAPER:id]
        out = out.replace(new RegExp(`${emph}?(${cite})${emph}(${tag})`, 'g'), '$1$2');
        // **(Author, Year)[PAPER:id]**
        out = out.replace(new RegExp(`${emph}(${cite}${tag})${emph}`, 'g'), '$1');
    }
    // Author-date parenthetical not immediately followed by a [PAPER:<id>] tag.
    out = out.replace(/\(\s*[A-Z][^()\n]{0,80}?,\s*\d{4}[a-z]?\s*\)(?!\s*\[PAPER:)/g, '');
    // Tidy fallout: space before punctuation, doubled spaces, and lines left with
    // only stray punctuation (e.g. a trailing "." from a removed citation sentence).
    out = out.replace(/[ \t]+([.,;:)])/g, '$1');
    out = out.replace(/[ \t]{2,}/g, ' ');
    out = out.replace(/^[ \t]*[.,;:]+[ \t]*$/gm, '');
    out = out.replace(/\n{3,}/g, '\n\n');
    // Restore the protected mermaid/code segments untouched.
    out = out.replace(/\x00(\d+)\x00/g, (_, i) => stash[+i]);
    return out;
}

/**
 * Convert LLM output containing author-date citations with hidden
 * [PAPER:<id>] trailers into compact numbered <cite> marks.
 *
 *   Example input : "...caching (Smith et al., 2024)[PAPER:p_abc] adjusts..."
 *   Example output: "...caching <cite class=\"inline-citation\" data-paper-id=\"p_abc\"
 *                    role=\"button\" tabindex=\"0\">[1]</cite> adjusts..."
 *
 * By default the visible author-date text is replaced with a compact superscript
 * "[N]", where N is the 1-based index of the paper in the `refs` array (matching
 * the numbered References panel). Indices are stable because mergeReferences
 * appends without reordering. This is the format used for pipeline/scaffold output.
 *
 * When `preserveVisibleText` is true (baseline chat), the visible author-date text
 * is kept inside the <cite> mark instead — e.g. "(Smith et al., 2024)" — so the
 * prose reads fluently. Orphan [PAPER:<id>] tokens with no visible text still fall
 * back to "[N]" in that mode.
 *
 * If a [PAPER:<id>] token has no matching entry in `refs`, the visible
 * author-date text is left as plain text and the trailer is stripped.
 * Orphaned [PAPER:<id>] tokens are also stripped.
 */
export function transformCitations(rawHtml: string, refs: RefEntry[], _preserveVisibleText = false): string {
    if (!rawHtml) return rawHtml;
    rawHtml = stripUntaggedCitations(rawHtml);
    const refMap = new Map<string, RefEntry>();
    (refs || []).forEach((r) => { if (r?.paperId) refMap.set(r.paperId, r); });

    // Match: optional visible text like "(Smith et al., 2024)" immediately
    // followed by [PAPER:<id>]. The visible-text group is optional so we
    // also clean up bare [PAPER:<id>] tokens.
    const re = /(\([^()\n]{1,200}?\))?\s*\[PAPER:([^\]\s]+)\]/g;

    return rawHtml.replace(re, (_match, visible: string | undefined, paperId: string) => {
        const pid = (paperId || '').trim();
        if (!pid) return visible || '';
        const ref = refMap.get(pid);
        if (!ref) {
            // Unknown ref — strip entirely (visible text may be hallucinated placeholder).
            return '';
        }
        const safeId = pid.replace(/"/g, '&quot;');
        // Unified author-date style everywhere: keep the LLM's inline "(Smith et al.,
        // 2024)" text when present, else derive a compact label from the ref. The
        // <cite> keeps data-paper-id so clicking still highlights the References panel
        // entry (CitationMark + ReferencesPanel). In chat, citeLinksFromHtml() further
        // wraps these in a URL <a> so they read like chat-message citations.
        const label = (visible && visible.trim()) || compactCitationLabel(ref);
        return `<cite class="inline-citation inline-citation--text" data-paper-id="${safeId}" data-variant="text" role="button" tabindex="0">${label}</cite>`;
    });
}

/** Compact "(Surname et al., Year)" label derived from a reference — the fallback
    used when the model emitted a bare [PAPER:id] with no visible author-date text. */
export function compactCitationLabel(ref: RefEntry): string {
    const authors = ref.authors || [];
    const surname = (name: string): string => {
        const n = (name || '').trim();
        if (n.includes(',')) return n.split(',')[0].trim();
        const parts = n.split(/\s+/);
        return parts[parts.length - 1] || n;
    };
    const first = authors.length ? surname(authors[0]) : (ref.title ? ref.title.slice(0, 24) : 'source');
    const etal = authors.length > 1 ? ' et al.' : '';
    const year = ref.year ? `, ${ref.year}` : '';
    return `(${first}${etal}${year})`;
}

/** Convert the unified author-date <cite data-paper-id="…">…</cite> marks into
    clickable URL links for the CHAT surface, so scaffold-result citations read and
    behave exactly like chat-message citations (open the paper in a new tab). Marks
    whose ref has no URL degrade to plain text (matching chat prose). */
export function citeLinksFromHtml(html: string, refs: RefEntry[]): string {
    if (!html) return html;
    const refMap = new Map<string, RefEntry>();
    (refs || []).forEach((r) => { if (r?.paperId) refMap.set(r.paperId, r); });
    return html.replace(
        /<cite\b[^>]*\bdata-paper-id="([^"]*)"[^>]*>([\s\S]*?)<\/cite>/g,
        (_m, pid: string, inner: string) => {
            const ref = refMap.get((pid || '').replace(/&quot;/g, '"'));
            if (ref?.url) {
                return `<a href="${ref.url}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
            }
            return inner;
        },
    );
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
    text = stripUntaggedCitations(text);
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
