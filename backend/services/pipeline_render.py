"""
pipeline_render.py — Python port of the pure rendering helpers in src/utils.ts.

The autonomous pipeline orchestrator runs scaffolding functions server-side, so it
must produce the SAME display-ready section HTML that the frontend manual pipeline
builds (so the agent's output is byte-comparable and the frontend can append it as-is
via the existing `editor:append` handler without any new rendering code).

These are direct ports of: inlineToHtml, markdownToHtml, transformCitations,
stripLegacyRefsBlocks, mergeReferences, filterCitedReferences — plus buildSectionHtml
from src/hooks/usePipelineRunner.ts. Keep them behaviourally in sync with the TS source.
"""
import re

NULL = "\x00"


def escape_attr(s: str) -> str:
    return (
        s.replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def _inline_to_html(text: str) -> str:
    """Port of inlineToHtml — bold/italic/LaTeX inline math."""
    stash = []

    def _stash_math(m):
        block, inline = m.group(1), m.group(2)
        latex = (block if block is not None else inline).strip()
        display = "yes" if block is not None else "no"
        stash.append(
            f'<span data-type="inlineMath" data-latex="{escape_attr(latex)}" '
            f'data-evaluate="no" data-display="{display}"></span>'
        )
        return f"{NULL}{len(stash) - 1}{NULL}"

    out = re.sub(r"\$\$([\s\S]*?)\$\$|\$([^$\n]+?)\$", _stash_math, text)
    out = re.sub(r"\*\*(.*?)\*\*", r"<strong>\1</strong>", out, flags=re.DOTALL)
    out = re.sub(r"\*(.*?)\*", r"<em>\1</em>", out, flags=re.DOTALL)
    out = re.sub(rf"{NULL}(\d+){NULL}", lambda m: stash[int(m.group(1))], out)
    return out


def markdown_to_html(md: str) -> str:
    """Port of markdownToHtml — subset of markdown used by AI text operations."""
    if not md:
        return md or ""
    blocks_out = []
    for block in md.split("\n\n"):
        if block.startswith("<"):
            blocks_out.append(block)
            continue
        # Headings
        m = re.match(r"^(#{1,6})\s", block)
        if m:
            level = len(m.group(1))
            text = _inline_to_html(re.sub(r"^#{1,6}\s+", "", block))
            blocks_out.append(f"<h{level}>{text}</h{level}>")
            continue
        # GFM pipe table
        table_lines = [l for l in block.split("\n") if l.strip()]
        if len(table_lines) >= 2 and all(l.strip().startswith("|") for l in table_lines):
            def parse_row(line):
                return [c.strip() for c in re.sub(r"^\||\|$", "", line.strip()).split("|")]

            def is_separator(line):
                return bool(re.match(r"^\|[\s|:-]+\|$", line.strip()))

            rows = []
            header_row = None
            for line in table_lines:
                if is_separator(line):
                    continue
                cells = parse_row(line)
                if header_row is None:
                    header_row = cells
                else:
                    rows.append(cells)
            if not header_row:
                blocks_out.append(f"<p>{block}</p>")
                continue
            ths = "".join(f"<th>{_inline_to_html(h)}</th>" for h in header_row)
            trs = "".join(
                "<tr>" + "".join(f"<td>{_inline_to_html(c)}</td>" for c in r) + "</tr>"
                for r in rows
            )
            blocks_out.append(f"<table><thead><tr>{ths}</tr></thead><tbody>{trs}</tbody></table>")
            continue
        lines = block.split("\n")
        # Bullet list
        if all(re.match(r"^\s*[-*]\s", l) or l.strip() == "" for l in lines):
            items = []
            for l in lines:
                if re.match(r"^\s*[-*]\s", l):
                    inner = _inline_to_html(re.sub(r"^\s*[-*]\s+", "", l))
                    items.append(f"<li>{inner}</li>")
            blocks_out.append("<ul>" + "".join(items) + "</ul>")
            continue
        # Numbered list
        if all(re.match(r"^\s*\d+\.\s", l) or l.strip() == "" for l in lines):
            items = []
            for l in lines:
                if re.match(r"^\s*\d+\.\s", l):
                    inner = _inline_to_html(re.sub(r"^\s*\d+\.\s+", "", l))
                    items.append(f"<li>{inner}</li>")
            blocks_out.append("<ol>" + "".join(items) + "</ol>")
            continue
        # Paragraph
        html = _inline_to_html(block).replace("\n", "<br>")
        blocks_out.append(f"<p>{html}</p>")
    return "".join(blocks_out)


def _compact_citation_label(ref: dict) -> str:
    """Compact "(Surname et al., Year)" fallback label from a reference dict."""
    authors = ref.get("authors") or []

    def _surname(name):
        n = (name or "").strip()
        if "," in n:
            return n.split(",")[0].strip()
        parts = n.split()
        return parts[-1] if parts else n

    if authors:
        first = _surname(authors[0])
        etal = " et al." if len(authors) > 1 else ""
    else:
        title = ref.get("title") or "source"
        first, etal = title[:24], ""
    year = ref.get("year")
    yr = f", {year}" if year else ""
    return f"({first}{etal}{yr})"


def transform_citations(raw_html: str, refs: list) -> str:
    """Port of transformCitations — (Author, Year)[PAPER:id] -> author-date <cite>.

    Unified author-date style: keep the model's visible "(Author, Year)" text when
    present, else derive a compact label. The <cite> keeps data-paper-id so the editor
    still highlights the References panel on click; the chat surface later rewraps these
    marks as URL links (citeLinksFromHtml) to match chat-message citations.
    """
    if not raw_html:
        return raw_html
    ref_map = {}
    for r in refs or []:
        pid = r.get("paperId") if isinstance(r, dict) else None
        if pid:
            ref_map[pid] = r

    def _repl(m):
        visible, paper_id = m.group(1), m.group(2)
        pid = (paper_id or "").strip()
        if not pid:
            return visible or ""
        ref = ref_map.get(pid)
        if ref is None:
            return ""
        safe_id = pid.replace('"', "&quot;")
        label = (visible or "").strip() or _compact_citation_label(ref)
        return (
            f'<cite class="inline-citation inline-citation--text" data-paper-id="{safe_id}" '
            f'data-variant="text" role="button" tabindex="0">{label}</cite>'
        )

    return re.sub(r"(\([^()\n]{1,200}?\))?\s*\[PAPER:([^\]\s]+)\]", _repl, raw_html)


def strip_legacy_refs_blocks(html: str) -> str:
    """Port of stripLegacyRefsBlocks — remove trailing References/Sources lists."""
    if not html:
        return html
    out = html
    out = re.sub(r'<div class="refs-block">[\s\S]*?</div>', "", out)
    out = re.sub(
        r"<p>\s*\*\*(References|Sources)[:：]\*\*[\s\S]*?</p>\s*(<p>\s*\[\d+\][\s\S]*?</p>\s*)*",
        "",
        out,
        flags=re.IGNORECASE,
    )
    out = re.sub(r"(?:\n|^)\*\*(References|Sources)[:：]\*\*[\s\S]*$", "", out, flags=re.IGNORECASE)
    out = re.sub(r"(?:<p>\s*\[\d+\][^<]*</p>\s*){1,}$", "", out)
    return out.strip()


def filter_cited_references(html_content: str, refs: list) -> list:
    """Port of filterCitedReferences — keep only refs whose paperId appears in HTML."""
    if not html_content or not refs:
        return []
    cited_ids = set(re.findall(r'data-paper-id="([^"]+)"', html_content))
    return [r for r in refs if isinstance(r, dict) and r.get("paperId") in cited_ids]


def merge_references(existing: list, incoming: list) -> list:
    """Port of mergeReferences — dedupe by paperId, existing first, stable order."""
    out = []
    seen = set()
    for r in (existing or []):
        pid = r.get("paperId") if isinstance(r, dict) else None
        if pid and pid not in seen:
            out.append(r)
            seen.add(pid)
    for r in (incoming or []):
        pid = r.get("paperId") if isinstance(r, dict) else None
        if pid and pid not in seen:
            out.append(r)
            seen.add(pid)
    return out


def build_section_html(function_type: str, selected_text: str, body_html: str) -> str:
    """Returns just the output body. The collapsible title block is built by the
    in-place replace handler in the frontend (mirrors buildSectionHtml in
    usePipelineRunner.ts), so no <hr>/<h3> heading is emitted here."""
    return body_html
