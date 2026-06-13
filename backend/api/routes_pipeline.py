"""
routes_pipeline.py — SSE endpoint for the autonomous (LLM-driven) scaffolding pipeline.

POST /api/pipeline/auto streams the orchestrator's events (plan / step_* / done) to the
frontend, which materializes them into the existing annotation + pipeline UI live.

The orchestrator drives execution through a synchronous `emit(event)` callback; we bridge
that push-callback into a pull-generator with a background thread + queue so Flask can
stream Server-Sent Events.
"""
import os
import json
import queue
import threading

from flask import Blueprint, request, jsonify, Response, stream_with_context
from langchain_aws import ChatBedrock

from knowledge_graph import get_user_graph, DEFAULT_UID
from services import pipeline_orchestrator as orchestrator

pipeline_bp = Blueprint('pipeline_bp', __name__)

# Short aliases the frontend can pass as `plannerModel`. The executor always stays the
# shared text_agent.llm (Qwen); only the planner/controller model varies.
PLANNER_MODELS = {
    "qwen": "qwen.qwen3-next-80b-a3b",
    "deepseek": "deepseek.v3.2",
    "gpt-oss": "openai.gpt-oss-120b-1:0",
    "minimax": "minimax.minimax-m2",
    "claude-haiku": "us.anthropic.claude-haiku-4-5-20251001-v1:0",
}


def _get_uid():
    from flask import g
    return getattr(g, 'uid', DEFAULT_UID)


def _build_planner_llm(planner_model: str):
    """Resolve a `plannerModel` alias/id to a ChatBedrock; None -> default executor llm."""
    if not planner_model:
        return None
    model_id = PLANNER_MODELS.get(planner_model, planner_model)
    return ChatBedrock(
        model_id=model_id,
        region_name=os.environ.get("AWS_DEFAULT_REGION", "us-east-2"),
        beta_use_converse_api=True,
        max_tokens=8192,
        model_kwargs={"temperature": 0.7},
    )


@pipeline_bp.route('/auto', methods=['POST'])
def auto_pipeline():
    """Run the autonomous pipeline and stream events over SSE."""
    uid = _get_uid()
    data = request.json or {}
    idea = data.get('idea', {})
    mode = data.get('mode', 'plan')
    planner_model = data.get('plannerModel', '')
    node_id = data.get('nodeId') or idea.get('nodeId') or 'auto-pipeline'

    if not idea.get('description') and not idea.get('title'):
        return jsonify({"error": "idea.title or idea.description is required"}), 400
    if mode not in ('plan', 'iterative'):
        return jsonify({"error": f"Unknown mode: {mode}"}), 400

    graph = get_user_graph(uid)
    graph.add_idea_node(node_id, title=idea.get('title', ''), description=idea.get('description', ''))
    snap = graph.checkpoint()

    try:
        planner_llm = _build_planner_llm(planner_model)
    except Exception as e:
        return jsonify({"error": f"Failed to build planner model '{planner_model}': {e}"}), 400

    event_q: "queue.Queue" = queue.Queue()
    SENTINEL = object()

    def emit(event):
        event_q.put(event)

    def worker():
        try:
            orchestrator.run(graph, idea, node_id, mode=mode, emit=emit, planner_llm=planner_llm)
        except Exception as e:
            print(f"[pipeline/auto] orchestrator error: {e}")
            event_q.put({"type": "error", "error": str(e)})
        finally:
            event_q.put(SENTINEL)

    threading.Thread(target=worker, daemon=True).start()

    def generate():
        while True:
            event = event_q.get()
            if event is SENTINEL:
                break
            yield f"data: {json.dumps(event)}\n\n"
        # After the run completes, emit the knowledge-graph delta so the live UI can
        # update the graph view (mirrors routes_agent's graphDelta handling).
        try:
            graph_delta = graph.delta_since(snap)
            graph.flush()
            yield f"data: {json.dumps({'type': 'graph_delta', 'graphDelta': graph_delta})}\n\n"
        except Exception as e:
            print(f"[pipeline/auto] graph delta failed: {e}")

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    }
    return Response(stream_with_context(generate()), content_type='text/event-stream', headers=headers)
