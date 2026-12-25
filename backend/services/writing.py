"""Plain writing requests from the editor ("Ask AI" in its "/" menu): no scaffold, just
the text the user asked for, ready to stand in their document."""

import re

from agents.dialogue_agent import react_agent
from agents.text_agent import _LANGUAGE_RULE, _NO_THINK_RULE
from services.graph_service import ingest_selected_candidates, peek_search_candidates
from services.status_bus import emit_status

_TAG_RE = re.compile(r"\[PAPER:([^\]]+)\]")
# An author-year in parentheses together with the tag that follows it.
_CITATION_RE = re.compile(r"\s?(?:\([^()\n]{0,120}\))?\s?\[PAPER:([^\]]+)\]")


def _text(content) -> str:
    if isinstance(content, list):
        content = "".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    text = re.sub(r"<think>.*?</think>", "", str(content or ""), flags=re.DOTALL)
    return re.sub(r"<[^>]*DSML[^>\s]*>?", "", text).strip()


def _prompt(user_input: dict, known_refs: str) -> str:
    before, after, passage = (str(user_input.get(k) or "").strip() for k in ("before", "after", "passage"))
    document = "\n\n".join(p for p in (before, "[[YOUR TEXT GOES HERE]]", after) if p)
    prompt = f"The author's document:\n<document>\n{document}\n</document>\n\n"
    if passage:
        prompt += f"The author highlighted this passage; the request is about it:\n<passage>\n{passage}\n</passage>\n\n"
    return f"{prompt}{known_refs}\nThe author's request:\n{user_input['request'].strip()}"


def run_writing_request(graph, cfg: dict, user_input: dict, node_id: str, known_refs: str, tool_labels: dict) -> dict:
    if not str(user_input.get("request") or "").strip():
        raise ValueError("write-request needs a request")
    messages = [("system", f"{cfg['persona']}{_LANGUAGE_RULE}{_NO_THINK_RULE}"), ("human", _prompt(user_input, known_refs))]
    config = {"configurable": {"node_id": node_id, "uid": graph.uid, "defer_ingest": True}, "recursion_limit": 14}
    emit_status("Writing…")
    state, announced = None, set()
    # Tool calls are only reliable in the "values" snapshots (see routes_agent's /stream).
    for state in react_agent.stream({"messages": messages}, config=config, stream_mode="values"):
        last = state["messages"][-1]
        for call in getattr(last, "tool_calls", None) or []:
            if call.get("id") not in announced:
                announced.add(call.get("id"))
                emit_status(tool_labels.get(call.get("name"), "Working…"))
        if getattr(last, "type", "") == "tool":
            emit_status("Writing…")
    text = _text(state["messages"][-1].content) if state else ""
    # LangGraph ends a run that hit its step limit with this message instead of an error.
    if not text or text.startswith("Sorry, need more steps"):
        raise ValueError("The writing request returned no text")

    known = {str(r.get("paperId")) for r in user_input.get("knownRefs") or [] if isinstance(r, dict)}
    cited = list(dict.fromkeys(m.strip() for m in _TAG_RE.findall(text)))
    found = peek_search_candidates(cited)
    refs = []
    for pid in cited:
        paper = found.get(pid) or graph.get_node(pid)
        if not paper or not paper.get("title"):
            continue
        year = str(paper.get("year") or "")
        refs.append({
            "paperId": pid,
            "title": paper["title"],
            "authors": paper.get("authors") if isinstance(paper.get("authors"), list) else [],
            "year": int(year) if year.isdigit() else None,
            "venue": paper.get("venue") or "",
            "url": paper.get("url") or "",
        })
    # A tag that leads to no paper was made up, so the citation goes with it.
    real = known | {r["paperId"] for r in refs}
    text = _CITATION_RE.sub(lambda m: m.group(0) if m.group(1).strip() in real else "", text)
    if refs:
        ingest_selected_candidates(graph, [r["paperId"] for r in refs], link_to_node=node_id or None)
    return {"output": text, "refs": "", "paperIds": [r["paperId"] for r in refs], "refsStructured": refs}
