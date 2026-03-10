"""
knowledge_graph.py — Per-canvas Knowledge Graph for IdeaTracker.

Stores:
    Node types : IdeaNode | Paper | Concept
    Edge types : cites | has_concept | spawned_from | contains_concept | cited_by

Usage:
    from knowledge_graph import canvas_graph
    canvas_graph.add_paper({...})
    canvas_graph.link("idea-1", "cites", "arxiv:2405.0001")
    subgraph = canvas_graph.query("idea-1", ["cites"], depth=2)
    delta = canvas_graph.delta_since(checkpoint)
"""

import json
import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

VALID_EDGE_TYPES = {
    "cites",           # IdeaNode → Paper
    "has_concept",     # IdeaNode → Concept
    "spawned_from",    # IdeaNode → IdeaNode
    "contains_concept",# Paper → Concept
    "cited_by",        # Paper → IdeaNode (inverse of cites)
    "concept_in",      # Concept → Paper (inverse of contains_concept)
}

class KnowledgeGraph:
    """
    Lightweight knowledge graph backed by dicts and persisted to JSON.
    Thread-safe via a single lock.
    """

    def __init__(self, db_path="knowledge_graph.json"):
        self._lock = threading.RLock()
        self._db_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), db_path)
        
        # { node_id: { "type": "Paper"|"Concept"|"IdeaNode", **attrs } }
        self._nodes: Dict[str, Dict[str, Any]] = {}
        # { (src_id, edge_type, tgt_id) } — ordered set via dict keys
        self._edges: Dict[Tuple, None] = {}
        # counters used for delta tracking
        self._paper_count = 0
        self._concept_count = 0
        self._edge_count = 0
        self._observers = []
        # { paper_id: threading.Event() } for async feature extraction synchronization
        self._concept_events: Dict[str, threading.Event] = {}
        
        self._load_from_disk()

    def _load_from_disk(self):
        if not os.path.exists(self._db_path):
            return
        try:
            with open(self._db_path, "r", encoding="utf-8") as f:
                data = json.load(f)
                self._nodes = data.get("nodes", {})
                edges_list = data.get("edges", [])
                self._edges = {tuple(e): None for e in edges_list}
                
                # Recalculate counters
                self._paper_count = sum(1 for n in self._nodes.values() if n.get("type") == "Paper")
                self._concept_count = sum(1 for n in self._nodes.values() if n.get("type") == "Concept")
                self._edge_count = len(self._edges)
        except Exception as e:
            print(f"Failed to load knowledge graph from disk: {e}")

    def _save_to_disk(self):
        try:
            with open(self._db_path, "w", encoding="utf-8") as f:
                json.dump({
                    "nodes": self._nodes,
                    "edges": list(self._edges.keys())
                }, f, indent=2)
        except Exception as e:
            print(f"Failed to save knowledge graph to disk: {e}")

    def clear(self):
        """Wipe all nodes and edges from memory and disk."""
        with self._lock:
            self._nodes.clear()
            self._edges.clear()
            self._paper_count = 0
            self._concept_count = 0
            self._edge_count = 0
            # Delete file if exists
            if os.path.exists(self._db_path):
                try:
                    os.remove(self._db_path)
                except Exception as e:
                    print(f"Failed to delete DB file: {e}")
            self._notify_observers("graph_cleared", {})

    def subscribe(self, callback):
        """Register a callback for graph updates."""
        with self._lock:
            self._observers.append(callback)

    def unsubscribe(self, callback):
        """Remove a callback."""
        with self._lock:
            if callback in self._observers:
                self._observers.remove(callback)

    def _notify_observers(self, event_type: str, data: dict):
        """Internal: broadcast change to all subscribers."""
        # Use a copy of observers to avoid deadlocks or iterator issues if subscriber unsubscribes
        with self._lock:
            current_observers = list(self._observers)
        
        for observer in current_observers:
            try:
                observer(event_type, data)
            except Exception as e:
                print(f"Error notifying observer: {e}")

    # ------------------------------------------------------------------
    # Node upsert helpers
    # ------------------------------------------------------------------

    def add_idea_node(self, node_id: str, title: str = "", description: str = "") -> str:
        """Register a canvas IdeaNode in the graph. Idempotent."""
        with self._lock:
            if node_id not in self._nodes:
                self._nodes[node_id] = {
                    "type": "IdeaNode",
                    "title": title,
                    "description": description,
                }
            else:
                # Keep attrs fresh
                self._nodes[node_id]["title"] = title
                self._nodes[node_id]["description"] = description
            self._notify_observers("node_added", {"id": node_id, "type": "IdeaNode"})
            self._save_to_disk()
        return node_id

    def add_paper(self, paper: dict) -> str:
        """
        Upsert a Paper node.  Returns the node id used in the graph.
        Expected keys: id, title, abstract, authors, year, venue
        """
        node_id = paper.get("id", "")
        if not node_id:
            return ""
        with self._lock:
            is_new = node_id not in self._nodes
            self._nodes[node_id] = {
                "type": "Paper",
                "title": paper.get("title", ""),
                "abstract": paper.get("abstract", ""),
                "authors": paper.get("authors", []),
                "year": paper.get("year"),
                "venue": paper.get("venue", ""),
                "url": paper.get("url", ""),
            }
            if is_new:
                self._paper_count += 1
                self._concept_events[node_id] = threading.Event()
            self._notify_observers("node_added", {"id": node_id, "type": "Paper"})
            self._save_to_disk()
        return node_id

    def add_concept(self, label: str) -> str:
        """Upsert a Concept node. Returns node id (= label normalised to lowercase)."""
        node_id = f"concept:{label.strip().lower()}"
        with self._lock:
            is_new = node_id not in self._nodes
            self._nodes[node_id] = {"type": "Concept", "label": label.strip()}
            if is_new:
                self._concept_count += 1
            self._notify_observers("node_added", {"id": node_id, "type": "Concept"})
            self._save_to_disk()
        return node_id

    # ------------------------------------------------------------------
    # Edge helpers
    # ------------------------------------------------------------------

    def link(self, src_id: str, edge_type: str, tgt_id: str):
        """Add a directed edge. Idempotent. Both endpoints must be known."""
        if edge_type not in VALID_EDGE_TYPES:
            raise ValueError(f"Unknown edge type: {edge_type}")
        
        with self._lock:
            # Defensive: if either node is unknown, link could cause UI crashes
            if src_id not in self._nodes or tgt_id not in self._nodes:
                print(f"WARNING: Attempted to link unknown node(s): {src_id} -> {tgt_id} (Type: {edge_type})")
                # We still allow it for now but we'll filter it in graph_detail output!
            
            key = (src_id, edge_type, tgt_id)
            if key not in self._edges:
                self._edges[key] = None
                self._edge_count += 1
                self._notify_observers("edge_added", {"source": src_id, "type": edge_type, "target": tgt_id})
                self._save_to_disk()

    # ------------------------------------------------------------------
    # Query
    # ------------------------------------------------------------------

    def query(self, node_id: str, relations: Optional[List[str]] = None, depth: int = 2) -> dict:
        """
        BFS from node_id following the given edge types (or all if None).
        Returns a dict:
            { "nodes": {id: attrs}, "edges": [(src, type, tgt)] }
        """
        visited_nodes: dict[str, dict] = {}
        visited_edges: list[tuple] = []

        with self._lock:
            if node_id not in self._nodes:
                return {"nodes": {}, "edges": []}

            queue = [(node_id, 0)]
            seen = {node_id}
            visited_nodes[node_id] = dict(self._nodes[node_id])

            while queue:
                current_id, current_depth = queue.pop(0)
                if current_depth >= depth:
                    continue
                for (src, etype, tgt) in list(self._edges.keys()):
                    if src != current_id:
                        continue
                    if relations and etype not in relations:
                        continue
                    visited_edges.append((src, etype, tgt))
                    if tgt not in seen and tgt in self._nodes:
                        seen.add(tgt)
                        visited_nodes[tgt] = dict(self._nodes[tgt])
                        queue.append((tgt, current_depth + 1))

        return {"nodes": visited_nodes, "edges": visited_edges}

    def get_papers_for_node(self, node_id: str) -> list[dict]:
        """Convenience: return all Paper nodes cited by a given IdeaNode."""
        subgraph = self.query(node_id, relations=["cites"], depth=1)
        return [
            {"id": nid, **attrs}
            for nid, attrs in subgraph["nodes"].items()
            if attrs.get("type") == "Paper"
        ]

    def get_concepts_for_node(self, node_id: str) -> list[str]:
        """Return labels of all concepts linked to an IdeaNode."""
        subgraph = self.query(node_id, relations=["has_concept", "cites", "contains_concept"], depth=2)
        return [
            attrs["label"]
            for attrs in subgraph["nodes"].values()
            if attrs.get("type") == "Concept"
        ]

    # ------------------------------------------------------------------
    # Delta tracking
    # ------------------------------------------------------------------

    def checkpoint(self) -> dict:
        """Take a snapshot of current counts for delta computation."""
        with self._lock:
            return {
                "papers": self._paper_count,
                "concepts": self._concept_count,
                "edges": self._edge_count,
            }

    def delta_since(self, snapshot: dict) -> dict:
        """Return counts of additions since an earlier checkpoint snapshot."""
        with self._lock:
            return {
                "addedPapers": self._paper_count - snapshot.get("papers", 0),
                "addedConcepts": self._concept_count - snapshot.get("concepts", 0),
                "addedEdges": self._edge_count - snapshot.get("edges", 0),
            }

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def stats(self) -> dict:
        with self._lock:
            type_counts: dict[str, int] = {}
            for attrs in self._nodes.values():
                t = attrs.get("type", "Unknown")
                type_counts[t] = type_counts.get(t, 0) + 1
            return {
                "totalNodes": len(self._nodes),
                "totalEdges": len(self._edges),
                "byType": type_counts,
            }


# Singleton used by app.py
canvas_graph = KnowledgeGraph()
