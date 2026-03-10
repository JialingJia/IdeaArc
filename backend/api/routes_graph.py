import json
import queue
from flask import Blueprint, jsonify, request, Response, stream_with_context
from knowledge_graph import canvas_graph

graph_bp = Blueprint('graph_bp', __name__)

@graph_bp.route('/events')
def graph_events():
    def event_stream():
        q = queue.Queue(maxsize=100)
        def observer(event_type, data):
            try:
                q.put_nowait({"event": event_type, "data": data})
            except queue.Full:
                pass # Drop event if client queue is overwhelmed

        canvas_graph.subscribe(observer)
        try:
            # Send initial connected message
            yield "data: {\"type\": \"connected\"}\n\n"
            while True:
                try:
                    # Keepalive/timeout checking
                    event = q.get(timeout=30)
                    yield f"data: {json.dumps(event)}\n\n"
                except queue.Empty:
                    # Heartbeat
                    yield "data: {\"type\": \"heartbeat\"}\n\n"
        except Exception as e:
            print(f"SSE Error: {e}")
        finally:
            canvas_graph.unsubscribe(observer)

    return Response(stream_with_context(event_stream()), mimetype="text/event-stream")


@graph_bp.route('', methods=['GET'])
def graph_stats():
    return jsonify(canvas_graph.stats())

@graph_bp.route('/detail', methods=['GET'])
def graph_detail():
    """Return every node and edge in the Knowledge Graph for live inspection."""
    with canvas_graph._lock:
        nodes_out = {nid: dict(attrs) for nid, attrs in canvas_graph._nodes.items()}
        # Defensive: Filter out edges referring to non-existent nodes (Prevents D3 crash)
        edges_out = [
            {"source": s, "type": t, "target": tgt}
            for (s, t, tgt) in canvas_graph._edges.keys()
            if s in nodes_out and tgt in nodes_out
        ]
    return jsonify({"nodes": nodes_out, "edges": edges_out,
                    "stats": canvas_graph.stats()})

@graph_bp.route('/node/<path:node_id>', methods=['GET'])
def graph_node(node_id):
    """Return the subgraph reachable from a single node (depth 2)."""
    subgraph = canvas_graph.query(node_id, depth=2)
    return jsonify(subgraph)

@graph_bp.route('/node/upsert', methods=['POST'])
def graph_node_upsert():
    """Update or insert an IdeaNode to the graph from the frontend."""
    data = request.json
    node_id = data.get("nodeId")
    title = data.get("title", "")
    description = data.get("description", "")
    
    if not node_id:
        return jsonify({"error": "Missing nodeId"}), 400
        
    snap = canvas_graph.checkpoint()
    canvas_graph.add_idea_node(node_id, title=title, description=description)
    
    graph_delta = canvas_graph.delta_since(snap)
    return jsonify({"status": "ok", "graphDelta": graph_delta})

@graph_bp.route('/link-batch', methods=['POST'])
def graph_link_batch():
    """Link a source idea node to multiple target papers/concepts."""
    data = request.json
    source_id = data.get("sourceId")
    target_ids = data.get("targetIds", [])
    edge_type = data.get("edgeType", "cites")
    source_content = data.get("sourceContent", {})
    
    if not source_id or not target_ids:
        return jsonify({"error": "Missing sourceId or targetIds"}), 400
        
    snap = canvas_graph.checkpoint()
    
    # Ensure source node exists (it was just created in frontend)
    canvas_graph.add_idea_node(
        source_id,
        title=source_content.get("title", ""),
        description=source_content.get("description", "")
    )
    
    for t_id in target_ids:
        if edge_type == "cites":
            canvas_graph.link(source_id, "cites", t_id)
            canvas_graph.link(t_id, "cited_by", source_id)
        else:
            canvas_graph.link(source_id, edge_type, t_id)
            
    graph_delta = canvas_graph.delta_since(snap)
    return jsonify({"status": "ok", "graphDelta": graph_delta})

@graph_bp.route('/clear', methods=['POST'])
def graph_clear():
    """Clear all nodes and edges from memory and disk."""
    canvas_graph.clear()
    return jsonify({"status": "ok"})
