import json
import queue
from flask import Blueprint, jsonify, request, Response, stream_with_context
from knowledge_graph import get_user_graph, DEFAULT_UID

graph_bp = Blueprint('graph_bp', __name__)


def _get_uid():
    """Get the current user's UID from Flask's g context, or fall back to default."""
    from flask import g
    return getattr(g, 'uid', DEFAULT_UID)


@graph_bp.route('', methods=['GET'])
def graph_stats():
    graph = get_user_graph(_get_uid())
    return jsonify(graph.stats())

@graph_bp.route('/detail', methods=['GET'])
def graph_detail():
    """Return every node and edge in the Knowledge Graph for live inspection."""
    graph = get_user_graph(_get_uid())
    nodes_out = graph.get_all_nodes()
    all_edges = graph.get_all_edges()
    # Defensive: Filter out edges referring to non-existent nodes (Prevents D3 crash)
    edges_out = [
        {"source": s, "type": t, "target": tgt}
        for (s, t, tgt) in all_edges
        if s in nodes_out and tgt in nodes_out
    ]
    return jsonify({"nodes": nodes_out, "edges": edges_out,
                    "stats": graph.stats()})

@graph_bp.route('/node/<path:node_id>', methods=['GET'])
def graph_node(node_id):
    """Return the subgraph reachable from a single node (depth 2)."""
    graph = get_user_graph(_get_uid())
    subgraph = graph.query(node_id, depth=2)
    return jsonify(subgraph)

@graph_bp.route('/node/upsert', methods=['POST'])
def graph_node_upsert():
    """Update or insert an IdeaNode to the graph from the frontend."""
    graph = get_user_graph(_get_uid())
    data = request.json
    node_id = data.get("nodeId")
    title = data.get("title", "")
    description = data.get("description", "")
    references = data.get("references", None)

    if not node_id:
        return jsonify({"error": "Missing nodeId"}), 400

    snap = graph.checkpoint()
    graph.add_idea_node(node_id, title=title, description=description, references=references)
    
    graph_delta = graph.delta_since(snap)
    graph.flush()
    return jsonify({"status": "ok", "graphDelta": graph_delta})

@graph_bp.route('/link-batch', methods=['POST'])
def graph_link_batch():
    """Link a source idea node to multiple target papers/concepts."""
    graph = get_user_graph(_get_uid())
    data = request.json
    source_id = data.get("sourceId")
    target_ids = data.get("targetIds", [])
    edge_type = data.get("edgeType", "cites")
    source_content = data.get("sourceContent", {})
    
    if not source_id or not target_ids:
        return jsonify({"error": "Missing sourceId or targetIds"}), 400
        
    snap = graph.checkpoint()
    
    # Ensure source node exists (it was just created in frontend)
    graph.add_idea_node(
        source_id,
        title=source_content.get("title", ""),
        description=source_content.get("description", "")
    )
    
    for t_id in target_ids:
        if edge_type == "cites":
            graph.link(source_id, "cites", t_id)
            graph.link(t_id, "cited_by", source_id)
        else:
            graph.link(source_id, edge_type, t_id)
            
    graph_delta = graph.delta_since(snap)
    graph.flush()
    return jsonify({"status": "ok", "graphDelta": graph_delta})

@graph_bp.route('/clear', methods=['POST'])
def graph_clear():
    """Clear all nodes and edges from memory and disk."""
    graph = get_user_graph(_get_uid())
    graph.clear()
    return jsonify({"status": "ok"})

@graph_bp.route('/node/<path:node_id>', methods=['DELETE'])
def graph_remove_node(node_id):
    """Remove one conversation's subgraph, keeping papers other chats still cite."""
    graph = get_user_graph(_get_uid())
    removed = graph.remove_idea_subgraph(node_id)
    graph.flush()
    return jsonify({"status": "ok", **removed})

@graph_bp.route('/prune-orphans', methods=['POST'])
def graph_prune_orphans():
    """Remove Paper/Concept nodes no IdeaNode reaches (unlinked orphans)."""
    graph = get_user_graph(_get_uid())
    removed = graph.prune_orphan_papers()
    graph.flush()
    return jsonify({"status": "ok", **removed})
