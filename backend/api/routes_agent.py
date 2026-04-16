import json
import re
from flask import Blueprint, request, jsonify, Response, stream_with_context
from langchain_core.messages import AIMessageChunk

from config.operations import OPERATION_CONFIG, get_session_history, clear_session
from knowledge_graph import get_user_graph, DEFAULT_UID
from services.operation_service import dispatch_operation
from services.graph_service import ingest_paper_unified
from agents.text_agent import _filter_and_renumber_refs, _filter_cited_refs
from agents.dialogue_agent import react_agent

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


# ===========================================================================
# UNIFIED AGENT ENDPOINT
# ===========================================================================

@agent_bp.route('', methods=['POST'])
def unified_agent():
    """
    Single entry point for all non-streaming idea operations.
    Streaming dialogue operations use /stream.
    """
    uid = _get_uid()
    graph = get_user_graph(uid)
    
    data = request.json
    operation = data.get('operation', '')
    node_content = data.get('nodeContent', {})         # { title, description }
    selected_text = data.get('selectedText', '')
    user_input = data.get('userInput', {})             # varies per operation
    session_id = data.get('sessionId', '')
    context = data.get('context', {})                  # e.g. abstractsContext, selectedDirection

    if operation not in OPERATION_CONFIG:
        return jsonify({"error": f"Unknown operation: {operation}"}), 400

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

    try:
        result_payload = dispatch_operation(graph, operation, cfg, node_content, selected_text, user_input, context, session_id)
        
        # Normalize and filter citations if refs are present.
        # For distill-finalize with explanations, the LLM now cites papers inline so
        # the filter correctly strips any papers that were not actually cited.
        if isinstance(result_payload, dict) and result_payload.get("refsStructured"):
            new_out, new_structured = _filter_cited_refs(result_payload.get("output"), result_payload["refsStructured"])
            result_payload["output"] = new_out
            result_payload["refsStructured"] = new_structured

    except Exception as e:
        print(f"Error in /api/agent ({operation}): {e}")
        return jsonify({"error": str(e)}), 500

    graph_delta = graph.delta_since(snap)
    graph.flush()
    return jsonify({
        "outputType": _output_type(cfg),
        "payload": result_payload,
        "graphDelta": graph_delta,
        "context": {}
    })


# ===========================================================================
# STREAMING DIALOGUE ENDPOINT
# ===========================================================================

@agent_bp.route('/stream', methods=['POST'])
def agent_stream():
    """
    SSE streaming endpoint for associate and think-outside-the-box dialogue turns.
    Also handles the dialogue synthesize conclusion.
    """
    uid = _get_uid()
    
    data = request.json
    operation = data.get('operation', '')
    session_id = data.get('sessionId', '')
    user_message = data.get('message', '')
    node_content = data.get('nodeContent', {})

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
    history.add_user_message(user_message)

    context_text = (
        f"Context Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
        f"IMPORTANT GUIDELINE:\n"
        f"1. Do NOT output a 'References' or bibliography section at the end of your response. The system will append the formatted reference links automatically.\n"
        f"2. If this is the start of the conversation (only 1 user message so far), treat it as an initial research direction/instruction. "
        f"Your goal is to ground your response in the 'Context Idea' above and the user's specific instruction to provide a brief, professional, and thought-provoking probing question that opens up the inquiry."
    )
    messages = [("system", f"{cfg['persona']}\n\n{context_text}")]
    messages.extend(history.messages)

    snap = graph.checkpoint()

    def generate():
        current_messages = messages.copy()
        final_state = None
        is_thinking = False
        content_yielded = False  # Track whether any visible content was streamed
        try:
            # Pass session_id and uid in config so tools can use them
            config = {"configurable": {"node_id": session_id, "uid": uid}, "recursion_limit": 20}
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

                        elif hasattr(msg, "tool_calls") and msg.tool_calls:
                            search_indicator = "\n\n*(Searching OpenAlex for literature...)*\n\n"
                            yield f"data: {json.dumps({'token': search_indicator})}\n\n"
                elif mode == "values":
                    final_state = payload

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
                for n_m in new_messages:
                    if getattr(n_m, "name", None) == "search_papers":
                        references.append(n_m.content)

                # Link papers found during dialogue to the graph
                stream_graph = get_user_graph(uid)
                for ref_block in references:
                    ref_text = _get_content_text(ref_block)
                    for paper in ref_text.split("\n\n---\n\n"):
                        p_str = _get_content_text(paper).strip()
                        lines = p_str.split("\n")
                        p_title, p_url, p_abstract = "", "", ""
                        for line in lines:
                            if line.startswith("Title: "):
                                p_title = line[7:]
                            elif line.startswith("URL: "):
                                p_url = line[5:]
                            elif line.startswith("Abstract: "):
                                p_abstract = line[10:]
                        if p_title:
                            paper_id = p_url.split("/")[-1] if p_url else p_title
                            ingest_paper_unified(stream_graph, {
                                "id": paper_id,
                                "title": p_title,
                                "abstract": p_abstract,
                                "authors": [],
                                "year": None,
                                "venue": "OpenAlex",
                            }, link_to_node=None)

                reference_appendix = ""
                if references:
                    reference_appendix = "\n\n**References:**\n"
                    for ref_block in references:
                        ref_text = _get_content_text(ref_block)
                        for paper in ref_text.split("\n\n---\n\n"):
                            p_str = _get_content_text(paper).strip()
                            lines = p_str.split("\n")
                            title = "Unknown Paper"
                            url = ""
                            for line in lines:
                                if line.startswith("Title: "):
                                    title = line[7:]
                                if line.startswith("URL: "):
                                    url = line[5:]
                            if url:
                                reference_appendix += f"- [{title}]({url})\n"
                    yield f"data: {json.dumps({'token': reference_appendix})}\n\n"

                    for n_m in reversed(new_messages):
                        if getattr(n_m, "type", None) == "ai" and not getattr(n_m, "tool_calls", []):
                            if hasattr(n_m, "content") and isinstance(n_m.content, str):
                                n_m.content += reference_appendix
                            break

                for n_m in new_messages:
                    content_str = _get_content_text(n_m.content)
                    if content_str:
                        # Use regex to strip the entire think block from saved history
                        n_m.content = re.sub(r'<think>.*?</think>', '', content_str, flags=re.DOTALL).strip()
                        n_m.content = re.sub(r'\n\n\*\*References:\*\*.*', '', n_m.content, flags=re.DOTALL).strip()
                    history.add_message(n_m)

                stream_graph.flush()

            end_graph = get_user_graph(uid)
            graph_delta = end_graph.delta_since(snap)
            yield f"data: {json.dumps({'done': True, 'graphDelta': graph_delta})}\n\n"
        except Exception as e:
            print(f"Streaming error: {e}")
            yield f"data: {json.dumps({'error': str(e)})}\n\n"

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",  # Disable nginx buffering for SSE
    }
    return Response(stream_with_context(generate()), content_type='text/event-stream', headers=headers)
