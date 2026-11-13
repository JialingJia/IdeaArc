import json
import re
import queue
import threading
from flask import Blueprint, request, jsonify, Response, stream_with_context
from langchain_core.messages import AIMessageChunk

from config.operations import OPERATION_CONFIG, get_session_history, clear_session
from knowledge_graph import get_user_graph, DEFAULT_UID
from services.operation_service import dispatch_operation
from services.graph_service import extract_concepts_for, ingest_selected_candidates
from services.status_bus import set_status_callback, clear_status_callback
from agents.text_agent import _filter_and_renumber_refs, _filter_cited_refs
from agents.dialogue_agent import react_agent, intro_agent
from langchain_core.messages import SystemMessage, HumanMessage, AIMessage

agent_bp = Blueprint('agent_bp', __name__)


def _get_uid():
    """Get the current user's UID from Flask's g context, or fall back to default."""
    from flask import g
    return getattr(g, 'uid', DEFAULT_UID)


def _get_content_text(content: any) -> str:
    """Safely extract text from message content, handling both strings and block lists."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        text_blocks = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                text_blocks.append(block.get("text", ""))
        text = "".join(text_blocks)
    else:
        text = str(content) if content is not None else ""
    
    # Strip DeepSeek/Bedrock internal control tags (e.g. <｜DSML｜function_calls)
    text = re.sub(r'<[^>]*DSML[^>]*>', '', text)
    text = re.sub(r'<[^>]*DSML[^>\s]*', '', text) # Handle unclosed tags
    return text


def _output_type(cfg: dict) -> str:
    spec = cfg.get("output_spec", "string")
    if spec == "string[]":
        return "options"
    if spec in ("node-object", "critique-array"):
        return "node"
    if spec == "stream":
        return "stream"
    return "text"

# ===========================================================================
# SESSION MANAGEMENT
# ===========================================================================

@agent_bp.route('/session/<session_id>', methods=['DELETE'])
def delete_session(session_id):
    """Clear the in-memory chat history for a dialogue session."""
    clear_session(session_id)
    return jsonify({"status": "ok"}), 200


@agent_bp.route('/session/<session_id>/messages', methods=['POST'])
def append_session_messages(session_id):
    """Append turns produced outside /stream to a dialogue's history.

    Streaming turns record themselves, but structured scaffolds (/api/agent) never
    touch the session store, so their results would be invisible to the next
    baseline_chat turn. The chat surface posts them here so the conversation the
    model sees matches the one on screen.
    """
    if not session_id:
        return jsonify({"error": "session_id is required"}), 400
    turns = (request.json or {}).get('messages')
    if not isinstance(turns, list):
        return jsonify({"error": "messages must be a list"}), 400

    history = get_session_history(session_id)
    added = 0
    for turn in turns:
        if not isinstance(turn, dict):
            continue
        content = (turn.get('content') or '').strip()
        role = turn.get('role')
        if not content:
            continue
        if role == 'user':
            history.add_user_message(content)
        elif role == 'assistant':
            history.add_ai_message(content)
        else:
            continue
        added += 1
    return jsonify({"status": "ok", "added": added}), 200


# ===========================================================================
# UNIFIED AGENT ENDPOINT
# ===========================================================================

def _execute_unified(uid: str, data: dict) -> dict:
    """Core of the unified agent endpoint, shared by the plain-JSON route and
    the SSE progress route. Raises on failure; the callers shape the error."""
    graph = get_user_graph(uid)

    operation = data.get('operation', '')
    node_content = data.get('nodeContent', {})         # { title, description }
    selected_text = data.get('selectedText', '')
    user_input = data.get('userInput', {})             # varies per operation
    session_id = data.get('sessionId', '')
    context = data.get('context', {})                  # e.g. abstractsContext, selectedDirection

    n_user = user_input.get("nodeId", "") if isinstance(user_input, dict) else ""
    n_ctx = context.get("nodeId", "") if isinstance(context, dict) else ""
    node_id = session_id or n_user or n_ctx
    if node_id and node_content:
        graph.add_idea_node(
            node_id,
            title=node_content.get("title", ""),
            description=node_content.get("description", "")
        )

    cfg = OPERATION_CONFIG[operation]
    snap = graph.checkpoint()

    result_payload = dispatch_operation(graph, operation, cfg, node_content, selected_text, user_input, context, session_id)

    # Normalize and filter citations if refs are present.
    # For decompose-finalize with explanations, the LLM now cites papers inline so
    # the filter correctly strips any papers that were not actually cited.
    if isinstance(result_payload, dict) and result_payload.get("refsStructured"):
        new_out, new_structured = _filter_cited_refs(result_payload.get("output"), result_payload["refsStructured"])
        result_payload["output"] = new_out
        result_payload["refsStructured"] = new_structured
        # Concept extraction is deferred at ingest time; now that we know
        # which papers were actually cited, extract concepts for just those.
        extract_concepts_for(graph, [r.get("paperId") for r in new_structured])

    graph_delta = graph.delta_since(snap)
    graph.flush()
    return {
        "outputType": _output_type(cfg),
        "payload": result_payload,
        "graphDelta": graph_delta,
        "context": {}
    }


@agent_bp.route('', methods=['POST'])
def unified_agent():
    """
    Single entry point for all non-streaming idea operations.
    Streaming dialogue operations use /stream; scaffold runs that want live
    progress statuses use /run-stream.
    """
    uid = _get_uid()
    data = request.json
    operation = data.get('operation', '')
    if operation not in OPERATION_CONFIG:
        return jsonify({"error": f"Unknown operation: {operation}"}), 400
    try:
        return jsonify(_execute_unified(uid, data))
    except Exception as e:
        print(f"Error in /api/agent ({operation}): {e}")
        return jsonify({"error": str(e)}), 500


@agent_bp.route('/title', methods=['POST'])
def conversation_title():
    """Short sidebar title for a chat conversation, from its first few exchanges."""
    from agents.text_agent import _run_chain
    data = request.json or {}
    messages = [m for m in (data.get('messages') or []) if (m.get('content') or '').strip()]
    if not any(m.get('role') == 'user' for m in messages):
        return jsonify({"title": ""})
    system = (
        "You name chat conversations about research ideas. Reply with ONLY a concise "
        "title of 3 to 7 words that captures the research topic the conversation has "
        "converged on. No quotes, no trailing punctuation, no prefix like 'Title:'."
    )
    # Cap each turn so long scaffold replies don't dominate the prompt.
    transcript = "\n\n".join(
        f"{'User' if m.get('role') == 'user' else 'Assistant'}: {m['content'].strip()[:1500]}"
        for m in messages
    )
    try:
        title = _get_content_text(_run_chain(system, f"Conversation:\n{transcript}")).strip().splitlines()[0]
        title = re.sub(r'^(title:\s*)', '', title, flags=re.I).strip(' "\'*#.')
        return jsonify({"title": title[:80]})
    except Exception as e:
        print(f"Error in /api/agent/title: {e}")
        return jsonify({"error": str(e)}), 500


@agent_bp.route('/run-stream', methods=['POST'])
def unified_agent_run_stream():
    """
    SSE variant of the unified agent endpoint. Runs the operation in a worker
    thread and forwards its fine-grained progress steps ("Searching papers…",
    "Reading paper full text…", emitted via services.status_bus) as
    {"status": ...} events, followed by a terminal {"result": ...} or
    {"error": ...} event. Used by both the chat scaffold cards and the editor
    Run button so users see what the system is doing instead of a bare spinner.
    """
    uid = _get_uid()
    data = request.json
    operation = data.get('operation', '')
    if operation not in OPERATION_CONFIG:
        return jsonify({"error": f"Unknown operation: {operation}"}), 400

    q = queue.Queue()

    def worker():
        # The status callback is thread-local, so it must be registered on THIS
        # thread (where dispatch_operation runs), not on the request thread.
        set_status_callback(lambda text: q.put({"status": text}))
        try:
            q.put({"result": _execute_unified(uid, data)})
        except Exception as e:
            print(f"Error in /api/agent/run-stream ({operation}): {e}")
            q.put({"error": str(e)})
        finally:
            clear_status_callback()
            q.put(None)  # terminate the SSE generator

    threading.Thread(target=worker, daemon=True).start()

    def generate():
        while True:
            item = q.get()
            if item is None:
                break
            yield f"data: {json.dumps(item)}\n\n"

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",  # Disable nginx buffering for SSE
    }
    return Response(stream_with_context(generate()), content_type='text/event-stream', headers=headers)


# ===========================================================================
# STREAMING ENDPOINT
# ===========================================================================

@agent_bp.route('/stream', methods=['POST'])
def agent_stream():
    """
    SSE streaming endpoint for baseline chat turns.
    """
    uid = _get_uid()
    
    data = request.json
    operation = data.get('operation', '')
    session_id = data.get('sessionId', '')
    user_message = data.get('message', '')
    node_content = data.get('nodeContent', {})
    # First-run tour mode: keep the demo light (one small search at most, a short answer).
    tour = bool(data.get('tour'))

    if operation not in OPERATION_CONFIG:
        return jsonify({"error": f"Unknown streaming operation: {operation}"}), 400

    # Register node to keep it fresh
    graph = get_user_graph(uid)
    if session_id and node_content:
        graph.add_idea_node(
            session_id,
            title=node_content.get("title", ""),
            description=node_content.get("description", "")
        )
        graph.flush()

    cfg = OPERATION_CONFIG[operation]
    history = get_session_history(session_id)
    # Session memory lives in-process, so a server restart (or the 48 h idle
    # eviction) empties it while the client still shows the full transcript.
    # Rebuild it from the recent turns the client sends — only when empty, so a
    # live session is never duplicated.
    if not history.messages:
        for turn in (data.get('priorTurns') or [])[-20:]:
            content = str((turn or {}).get('content') or '').strip()[:6000]
            if not content:
                continue
            if turn.get('role') == 'user':
                history.add_user_message(content)
            elif turn.get('role') == 'assistant':
                history.add_ai_message(content)
        if history.messages:
            print(f"[agent/stream] Rebuilt session {session_id} from {len(history.messages)} client turns")
    history.add_user_message(user_message)

    citation_rules = (
        "CITATION RULES (strictly enforced):\n"
        "- When you cite a paper, use EXACTLY the 'Cite as:' format from the search_papers result: (Author, Year)[PAPER:<ID>]\n"
        "- The [PAPER:<ID>] tag MUST appear IMMEDIATELY after the author-year parenthetical — inline in the sentence, not at the end.\n"
        "  CORRECT:   '...as shown by (Smith et al., 2024)[PAPER:openalex:W123] in a recent study...'\n"
        "  WRONG:     '...as shown by (Smith et al., 2024) in a recent study [PAPER:openalex:W123].'\n"
        "  WRONG:     '...as shown by Smith et al. (2024) in a recent study [PAPER:openalex:W123].'\n"
        "- NEVER write '(Author, Year)' or 'Author (Year)' style references without an immediately-following [PAPER:<ID>] tag.\n"
        "- ONLY cite papers returned by search_papers or query_graph in this conversation. Never cite from memory.\n"
        "- A citation without a [PAPER:<ID>] tag directly after it is a hallucination — do not produce one.\n"
        "- PLACEMENT: attach each citation to the specific claim it supports, right where that claim is made. "
        "Do NOT pile multiple sources at the end of a sentence (e.g. 'as shown by X, Y, and Z'). "
        "If a sentence makes several points from different papers, split it into shorter sentences so each citation sits next to its own claim.\n"
        "- Use the exact paperId from the 'Cite as:' hint in each search result."
    )
    if operation == "baseline_chat":
        context_text = (
            f"Context Editor Content: {node_content.get('description', 'None')}\n\n"
            f"IMPORTANT GUIDELINE:\n"
            f"1. Do NOT output a 'References' or bibliography section at the end of your response. The system will append the formatted reference links automatically.\n"
            f"2. {citation_rules}\n"
        )
    else:
        context_text = (
            f"Context Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
            f"IMPORTANT GUIDELINE:\n"
            f"1. Do NOT output a 'References' or bibliography section at the end of your response. The system will append the formatted reference links automatically.\n"
            f"2. {citation_rules}\n"
            f"3. If this is the start of the conversation (only 1 user message so far), treat it as an initial research direction/instruction. "
            f"Your goal is to ground your response in the 'Context Idea' above and the user's specific instruction to provide a brief, professional, and thought-provoking probing question that opens up the inquiry."
        )
    if tour:
        context_text += (
            "\nTOUR MODE (this is a quick first-run demo, so keep it light):\n"
            "- HARD LIMIT: 90 words total, in at most 2 short paragraphs. No headings, no tables, no diagrams, no lists. Stop as soon as the point is made.\n"
            "- Do NOT search unless the user explicitly asks for papers, evidence or references. If you do search, make AT MOST ONE "
            "search_papers call and cite at most 2 of the results.\n"
            "- Never call get_full_text or query_graph.\n"
        )
    messages = [("system", f"{cfg['persona']}\n\n{context_text}")]
    messages.extend(history.messages)

    snap = graph.checkpoint()

    # Map each tool the ReAct agent may call to a human-readable step label so the
    # frontend loading indicator can show what the system is actually doing instead
    # of generic dots. Unknown tools fall back to a neutral "Working…".
    _TOOL_STATUS = {
        "search_papers": "Searching literature…",
        "query_graph": "Exploring your knowledge graph…",
        "get_full_text": "Reading paper full text…",
    }

    def _status(text):
        return f"data: {json.dumps({'status': text})}\n\n"

    def _tool_call_meta(tc):
        """Extract (id, name) from a tool_call whether it's a dict or an object."""
        if isinstance(tc, dict):
            return tc.get("id"), tc.get("name", "")
        return getattr(tc, "id", None), getattr(tc, "name", "")

    def generate():
        current_messages = messages.copy()
        final_state = None
        is_thinking = False
        content_yielded = False  # Track whether any visible content was streamed
        announced_tools = set()  # tool_call ids already surfaced as a status step
        try:
            # Initial phase: replaces the bare dots the moment the placeholder bubble
            # appears, before the agent has decided to answer or call a tool.
            yield _status("Thinking…")
            # Pass session_id and uid in config so tools can use them
            # defer_ingest: the search tool only STASHES candidates instead of
            # linking every hit; we ingest only the papers the answer cites below.
            config = {"configurable": {"node_id": session_id, "uid": uid, "defer_ingest": True}, "recursion_limit": 20}
            if tour:
                # Light tour: small lookups (3 papers) and a short tool loop.
                config = {"configurable": {"node_id": session_id, "uid": uid, "defer_ingest": True, "search_limit": 3}, "recursion_limit": 6}
            for event in react_agent.stream(
                {"messages": current_messages},
                config=config,
                stream_mode=["messages", "values"]
            ):
                mode, payload = event
                if mode == "messages":
                    msg, metadata = payload
                    if hasattr(msg, "content"):
                        # Accept the "agent" node name. Some LangGraph versions use a
                        # different key or omit it entirely; fall back to checking the
                        # message type so content is never silently dropped.
                        node = metadata.get("langgraph_node") or metadata.get("node", "")
                        is_agent_msg = (node == "agent") or (
                            not node and type(msg).__name__ in ("AIMessage", "AIMessageChunk")
                        )
                        if is_agent_msg:
                            content = _get_content_text(msg.content)
                            if not content:
                                continue

                            # Handle <think> tags statefully
                            if "<think>" in content:
                                is_thinking = True
                                content = content.split("<think>")[-1]

                            if "</think>" in content:
                                is_thinking = False
                                content = content.split("</think>")[-1]

                            if not is_thinking and content.strip():
                                yield f"data: {json.dumps({'token': content})}\n\n"
                                content_yielded = True
                elif mode == "values":
                    final_state = payload
                    # Surface each tool step as a structured status the moment the
                    # agent decides to call it. We detect it here (state snapshot after
                    # the agent node, before the tool runs) rather than off the message
                    # chunks: a tool-calling AIMessageChunk usually carries empty
                    # content and is consumed by the agent-message branch above, so its
                    # tool_calls were never seen. Announce each call id once.
                    #
                    # Only scan messages produced in THIS turn (beyond the input). The
                    # session history persists prior turns' AIMessages *with* their
                    # tool_calls, so scanning the whole state would replay an earlier
                    # turn's search_papers call and show a phantom "Searching literature…"
                    # on a normal question that never searches or cites anything.
                    state_msgs = payload.get("messages", []) if isinstance(payload, dict) else []
                    for m in state_msgs[len(current_messages):]:
                        for tc in (getattr(m, "tool_calls", None) or []):
                            tc_id, tc_name = _tool_call_meta(tc)
                            if tc_id and tc_id not in announced_tools:
                                announced_tools.add(tc_id)
                                yield _status(_TOOL_STATUS.get(tc_name, "Working…"))

            # Fallback: if the streaming loop produced no visible text (e.g. the model
            # wrapped its entire response in <think> tags, or the langgraph_node metadata
            # key is absent in the deployed version), extract the final AI message from
            # final_state so the user always sees a response.
            if not content_yielded and final_state and "messages" in final_state:
                new_msgs = final_state["messages"][len(current_messages):]
                for n_m in reversed(new_msgs):
                    if getattr(n_m, "type", None) == "ai" and not getattr(n_m, "tool_calls", []):
                        fallback = _get_content_text(n_m.content)
                        fallback = re.sub(r'<think>.*?</think>', '', fallback, flags=re.DOTALL).strip()
                        if fallback:
                            yield f"data: {json.dumps({'token': fallback})}\n\n"
                            content_yielded = True
                            break

            if final_state and "messages" in final_state:
                new_messages = final_state["messages"][len(current_messages):]
                references = []
                query_graph_papers = []
                for n_m in new_messages:
                    if getattr(n_m, "name", None) == "search_papers":
                        references.append(n_m.content)
                    elif getattr(n_m, "name", None) == "query_graph":
                        try:
                            qg_data = json.loads(n_m.content)
                            query_graph_papers.extend(qg_data.get("relatedPapers", []))
                        except Exception:
                            pass

                # Only surface a finalization step when there is actually reference
                # work to do (ingestion + concept extraction) — covers the gap between
                # the last token and the terminal 'done' event.
                if references:
                    yield _status("Organizing references…")

                # Citation-driven ingestion: the search tool only STASHED its hits
                # (defer_ingest), so persist ONLY the papers the answer actually
                # cites via [PAPER:id]. This keeps uncited search results out of the
                # graph. cited_pids is reused below for the refs filter + concepts.
                stream_graph = get_user_graph(uid)
                answer_text = " ".join(
                    _get_content_text(n_m.content) for n_m in new_messages
                    if getattr(n_m, "type", None) == "ai"
                )
                cited_pids = set(re.findall(r'\[PAPER:([^\]\s]+)\]', answer_text))
                ingest_selected_candidates(stream_graph, list(cited_pids), link_to_node=session_id or None)

                reference_appendix = ""
                refs_structured = []
                if references:
                    # Build refsStructured from papers found during dialogue.
                    # Do NOT stream a **References:** token — send the structured
                    # list in the 'done' event so the frontend renders clickable
                    # inline <cite> marks and populates the References panel.
                    for ref_block in references:
                        ref_text = _get_content_text(ref_block)
                        for paper in ref_text.split("\n\n---\n\n"):
                            p_str = _get_content_text(paper).strip()
                            p_lines = p_str.split("\n")
                            p_id, p_title, p_url, p_authors_str, p_year_str, p_venue = "", "", "", "", "", ""
                            for line in p_lines:
                                if line.startswith("ID: "):
                                    p_id = line[4:]
                                elif line.startswith("Title: "):
                                    p_title = line[7:]
                                elif line.startswith("URL: "):
                                    p_url = line[5:]
                                elif line.startswith("Authors: "):
                                    p_authors_str = line[9:]
                                elif line.startswith("Year: "):
                                    p_year_str = line[6:]
                                elif line.startswith("Venue: "):
                                    p_venue = line[7:]
                            if p_title:
                                paper_id = p_id if p_id else (p_url.split("/")[-1] if p_url else p_title)
                                p_authors = [a.strip() for a in p_authors_str.split(",")] if p_authors_str else []
                                p_year = int(p_year_str) if p_year_str.isdigit() else None
                                refs_structured.append({
                                    "paperId": paper_id,
                                    "title": p_title,
                                    "authors": p_authors,
                                    "year": p_year,
                                    "venue": p_venue or "OpenAlex",
                                    "url": p_url,
                                })

                for p in query_graph_papers:
                    pid = p.get("id")
                    if pid and not any(r["paperId"] == pid for r in refs_structured):
                        node = stream_graph.get_node(pid) if stream_graph else None
                        authors_node = (node.get("authors") or []) if node else []
                        refs_structured.append({
                            "paperId": pid,
                            "title": (node.get("title") or p.get("title", "")) if node else p.get("title", ""),
                            "authors": authors_node if isinstance(authors_node, list) else [],
                            "year": (node.get("year") or None) if node else None,
                            "venue": (node.get("venue") or "") if node else "",
                            "url": (node.get("url") or "") if node else "",
                        })

                # The dialogue surfaces every searched paper as a candidate ref.
                # Filter to only papers actually cited (`[PAPER:id]`) in the answer
                # so the References panel and Add-to-Editor don't pick up uncited
                # papers. If the reply cited nothing, keep the full list rather than
                # silently dropping everything (mirrors _filter_cited_refs).
                # cited_pids was computed above for citation-driven ingestion.
                if cited_pids:
                    refs_structured = [r for r in refs_structured if r.get("paperId") in cited_pids]

                # Build appendix string for history persistence only (not streamed)
                reference_appendix = "\n\n**References:**\n"
                for ref_entry in refs_structured:
                    t = ref_entry["title"]
                    u = ref_entry["url"]
                    if u:
                        reference_appendix += f"- [{t}]({u})\n"

                for n_m in reversed(new_messages):
                    if getattr(n_m, "type", None) == "ai" and not getattr(n_m, "tool_calls", []):
                        if hasattr(n_m, "content") and isinstance(n_m.content, str):
                            n_m.content += reference_appendix
                        break

                # Concept extraction is deferred at ingest time; run it for the
                # papers actually cited in the answer (cited_pids computed above).
                if cited_pids:
                    extract_concepts_for(stream_graph, list(cited_pids))

                # Save only the assistant's visible reply text to the session memory.
                # Tool calls and raw tool results (search hits, full text, graph
                # queries) are left out so the prompt doesn't grow with every round
                # of search output. Earlier answers keep their [PAPER:id] tags, and
                # the model can still reach cited papers via query_graph /
                # get_full_text. This does not affect the knowledge graph: ingestion
                # above reads this turn's messages, not the session memory.
                reply_parts = []
                for n_m in new_messages:
                    if getattr(n_m, "type", None) != "ai":
                        continue
                    content_str = _get_content_text(n_m.content)
                    if not content_str:
                        continue
                    # Strip think blocks and references appendix from saved history
                    content_str = re.sub(r'<think>.*?</think>', '', content_str, flags=re.DOTALL).strip()
                    content_str = re.sub(r'\n\n\*\*References:\*\*.*', '', content_str, flags=re.DOTALL).strip()
                    if content_str:
                        reply_parts.append(content_str)
                if reply_parts:
                    history.add_ai_message("\n\n".join(reply_parts))

                stream_graph.flush()

            end_graph = get_user_graph(uid)
            graph_delta = end_graph.delta_since(snap)
            # Include refsStructured in the done event so the frontend can register
            # clickable citations and update the References panel on Apply to Editor.
            yield f"data: {json.dumps({'done': True, 'graphDelta': graph_delta, 'refsStructured': refs_structured})}\n\n"
        except Exception as e:
            print(f"Streaming error: {e}")
            yield f"data: {json.dumps({'error': str(e)})}\n\n"

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",  # Disable nginx buffering for SSE
    }
    return Response(stream_with_context(generate()), content_type='text/event-stream', headers=headers)


# ===========================================================================
# FIRST-RUN INTRO (stateless, side-effect free)
# ===========================================================================

@agent_bp.route('/intro-stream', methods=['POST'])
def intro_stream():
    """Conversational first-run intro. The client resends the whole intro transcript each
    turn; nothing is written to session_store, the knowledge graph, or ingestion."""
    data = request.get_json(silent=True) or {}
    turns = data.get('turns') or []
    # Build alternating user/assistant turns (Converse requires alternation and a user
    # first): merge consecutive same-role turns, and open with a user note if needed.
    cleaned = []
    for t in turns[-40:]:
        text = str((t or {}).get('content', ''))[:2500]
        if not text.strip():
            continue
        role = 'assistant' if (t or {}).get('role') == 'assistant' else 'user'
        if cleaned and cleaned[-1][0] == role:
            cleaned[-1] = (role, cleaned[-1][1] + "\n\n" + text)
        else:
            cleaned.append((role, text))
    # Example start: the transcript opens with the user's idea (they loaded a ready-made
    # example), so no welcome was ever shown. Say so in the turn itself — a rule buried in
    # the persona loses to its "first message = welcome list" instruction.
    if cleaned and cleaned[0][0] == 'user' and not any(r == 'assistant' for r, _ in cleaned):
        cleaned[0] = ('user', (
            "(The user loaded a ready-made example idea, shown below, instead of typing one. This IS their idea, so the "
            "welcome step is already over: do NOT list the seven moves, do NOT ask for an idea, and do NOT emit <idea> markers. "
            "In one friendly line, say there are seven kinds of thinking help to try on it, then respond to THIS idea "
            "exactly as in step 2 of the flow, tailored to its content.)\n\n" + cleaned[0][1]
        ))
    if not cleaned or cleaned[0][0] == 'assistant':
        cleaned.insert(0, ('user', "(The user just opened the chat for the first time. Begin the introduction.)" if not cleaned
                           else "(The user opened the chat.)"))
    if cleaned[-1][0] == 'assistant':
        cleaned.append(('user', "(Continue.)"))
    # variant "plain" = the plain-chat tour (prompting coach); default = scaffold-chat tour.
    persona_key = "intro_chat_plain" if data.get("variant") == "plain" else "intro_chat"
    messages = [SystemMessage(content=OPERATION_CONFIG[persona_key]["persona"])]
    for role, text in cleaned:
        messages.append(AIMessage(content=text) if role == 'assistant' else HumanMessage(content=text))

    def _status(text):
        return f"data: {json.dumps({'status': text})}\n\n"

    def generate():
        is_thinking = False
        announced = set()
        yielded = False
        final_state = None
        try:
            for event in intro_agent.stream(
                {"messages": messages},
                config={"recursion_limit": 6},
                stream_mode=["messages", "values"],
            ):
                mode, payload = event
                if mode == "messages":
                    msg, metadata = payload
                    node = metadata.get("langgraph_node") or metadata.get("node", "")
                    if (node == "agent") or (not node and type(msg).__name__ in ("AIMessage", "AIMessageChunk")):
                        content = _get_content_text(msg.content)
                        if not content:
                            continue
                        if "<think>" in content:
                            is_thinking = True
                            content = content.split("<think>")[-1]
                        if "</think>" in content:
                            is_thinking = False
                            content = content.split("</think>")[-1]
                        if not is_thinking and content.strip():
                            yield f"data: {json.dumps({'token': content})}\n\n"
                            yielded = True
                elif mode == "values":
                    final_state = payload
                    for m in (payload.get("messages", []) if isinstance(payload, dict) else [])[len(messages):]:
                        for tc in (getattr(m, "tool_calls", None) or []):
                            tc_id = tc.get("id") if isinstance(tc, dict) else getattr(tc, "id", None)
                            if tc_id and tc_id not in announced:
                                announced.add(tc_id)
                                yield _status("Taking a quick look at the literature…")
            if not yielded and final_state and "messages" in final_state:
                for n_m in reversed(final_state["messages"][len(messages):]):
                    if getattr(n_m, "type", None) == "ai" and not getattr(n_m, "tool_calls", []):
                        fb = re.sub(r'<think>.*?</think>', '', _get_content_text(n_m.content), flags=re.DOTALL).strip()
                        if fb:
                            yield f"data: {json.dumps({'token': fb})}\n\n"
                            break
            yield f"data: {json.dumps({'done': True})}\n\n"
        except Exception as e:
            print(f"Intro streaming error: {e}")
            yield f"data: {json.dumps({'error': str(e)})}\n\n"

    headers = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    return Response(stream_with_context(generate()), content_type='text/event-stream', headers=headers)
