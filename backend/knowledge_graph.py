"""
knowledge_graph.py — Per-user Knowledge Graph for IdeaTracker.

Stores:
    Node types : IdeaNode | Paper | Concept
    Edge types : cites | has_concept | spawned_from | contains_concept | cited_by

Usage:
    from knowledge_graph import get_user_graph
    graph = get_user_graph("user123")
    graph.add_paper({...})
    graph.link("idea-1", "cites", "arxiv:2405.0001")
    subgraph = graph.query("idea-1", ["cites"], depth=2)
    delta = graph.delta_since(checkpoint)
    graph.flush()  # Batched write at end of request
"""

import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
from google.cloud import firestore
import firebase_admin
from firebase_admin import firestore as fb_firestore

VALID_EDGE_TYPES = {
    "cites",           # IdeaNode → Paper
    "has_concept",     # IdeaNode → Concept
    "spawned_from",    # IdeaNode → IdeaNode
    "contains_concept",# Paper → Concept
    "cited_by",        # Paper → IdeaNode (inverse of cites)
    "concept_in",      # Concept → Paper (inverse of contains_concept)
}


class UserKnowledgeGraph:
    """
    Per-user knowledge graph backed by dicts and persisted to Firestore.
    Thread-safe via a single lock.
    """

    def __init__(self, uid: str):
        self._uid = uid
        self._lock = threading.RLock()
        self._dirty = False

        # { node_id: { "type": "Paper"|"Concept"|"IdeaNode", **attrs } }
        self._nodes: Dict[str, Dict[str, Any]] = {}
        # { (src_id, edge_type, tgt_id) }
        self._edges: Dict[Tuple, None] = {}
        # counters
        self._paper_count = 0
        self._concept_count = 0
        self._edge_count = 0
        self._concept_events: Dict[str, threading.Event] = {}

        self._load()

    @property
    def uid(self) -> str:
        return self._uid

    def _is_guest(self) -> bool:
        """Return True if this graph belongs to a guest (not-logged-in) user."""
        return self._uid == "local_user"

    def _get_db(self):
        """Get Firestore client using firebase-admin."""
        try:
            # Assumes firebase_admin.initialize_app() was called in middleware/auth.py
            return fb_firestore.client()
        except Exception:
            # Fallback for local testing if firebase_admin isn't initialized
            return firestore.Client()

    def _load(self):
        """Load graph from Firestore. Skipped for guest users."""
        if self._is_guest():
            return  # Guest mode — in-memory only, no Firestore
        try:
            db = self._get_db()
            user_ref = db.collection("users").document(self._uid)
            
            # Load Nodes
            nodes_ref = user_ref.collection("nodes")
            for doc in nodes_ref.stream():
                self._nodes[doc.id] = doc.to_dict()

            # Load Edges
            edges_ref = user_ref.collection("edges")
            for doc in edges_ref.stream():
                d = doc.to_dict()
                edge_tuple = (d["source"], d["type"], d["target"])
                self._edges[edge_tuple] = None

            # Recalculate counters
            self._paper_count = sum(1 for n in self._nodes.values() if n.get("type") == "Paper")
            self._concept_count = sum(1 for n in self._nodes.values() if n.get("type") == "Concept")
            self._edge_count = len(self._edges)
        except Exception as e:
            print(f"Failed to load knowledge graph from Firestore for user {self._uid}: {e}")

    def flush(self):
        """Persist in-memory changes to Firestore. Skipped for guest users."""
        if self._is_guest():
            return  # Guest mode — no persistence
        with self._lock:
            if not self._dirty:
                return
            try:
                db = self._get_db()
                user_ref = db.collection("users").document(self._uid)
                
                # Firestore batches are capped at 500 operations.
                # For small graphs (<500 entities), we use one batch.
                batch = db.batch()
                op_count = 0

                # Upsert all nodes
                for node_id, attrs in self._nodes.items():
                    node_ref = user_ref.collection("nodes").document(node_id)
                    batch.set(node_ref, attrs)
                    op_count += 1
                    if op_count >= 500:
                        batch.commit()
                        batch = db.batch()
                        op_count = 0

                # Upsert all edges
                for (src, etype, tgt) in self._edges.keys():
                    # Generate a stable ID for the edge to avoid duplicates
                    edge_id = f"{src}_{etype}_{tgt}".replace("/", "_")
                    edge_ref = user_ref.collection("edges").document(edge_id)
                    batch.set(edge_ref, {
                        "source": src,
                        "type": etype,
                        "target": tgt
                    })
                    op_count += 1
                    if op_count >= 500:
                        batch.commit()
                        batch = db.batch()
                        op_count = 0

                if op_count > 0:
                    batch.commit()

                self._dirty = False
            except Exception as e:
                print(f"Failed to save knowledge graph to Firestore for user {self._uid}: {e}")

    def _mark_dirty(self):
        """Mark the graph as having unsaved changes."""
        self._dirty = True

    # ------------------------------------------------------------------
    # Public read API (replaces external access to _nodes, _edges, _lock)
    # ------------------------------------------------------------------

    def has_node(self, node_id: str) -> bool:
        """Check if a node exists in the graph."""
        with self._lock:
            return node_id in self._nodes

    def get_node(self, node_id: str) -> Optional[Dict[str, Any]]:
        """Get a copy of a node's attributes, or None if not found."""
        with self._lock:
            node = self._nodes.get(node_id)
            return dict(node) if node else None

    def get_all_nodes(self) -> Dict[str, Dict[str, Any]]:
        """Get a copy of all nodes."""
        with self._lock:
            return {nid: dict(attrs) for nid, attrs in self._nodes.items()}

    def get_all_edges(self) -> List[Tuple]:
        """Get a copy of all edges as a list of (src, type, tgt) tuples."""
        with self._lock:
            return list(self._edges.keys())

    def get_edges_from(self, src_id: str, edge_type: Optional[str] = None) -> List[str]:
        """Get target node IDs for all edges from src_id, optionally filtered by edge_type."""
        with self._lock:
            targets = []
            for (src, etype, tgt) in self._edges.keys():
                if src == src_id:
                    if edge_type is None or etype == edge_type:
                        targets.append(tgt)
            return targets

    # ------------------------------------------------------------------
    # Concept event management (replaces external access to _concept_events)
    # ------------------------------------------------------------------

    def set_concept_event(self, paper_id: str, event: threading.Event):
        """Register a threading.Event for concept extraction synchronization."""
        with self._lock:
            self._concept_events[paper_id] = event

    def get_concept_event(self, paper_id: str) -> Optional[threading.Event]:
        """Get the threading.Event for a paper's concept extraction, or None."""
        with self._lock:
            return self._concept_events.get(paper_id)

    def remove_concept_event(self, paper_id: str):
        """Remove a concept extraction event after it's completed."""
        with self._lock:
            self._concept_events.pop(paper_id, None)

    def clear_concept_event(self, paper_id: str):
        """Reset (clear) a concept extraction event."""
        with self._lock:
            event = self._concept_events.get(paper_id)
            if event:
                event.clear()

    # ------------------------------------------------------------------
    # Graph clear
    # ------------------------------------------------------------------

    def clear(self):
        """Wipe all nodes and edges from memory and Firestore."""
        with self._lock:
            if not self._is_guest():
                try:
                    db = self._get_db()
                    user_ref = db.collection("users").document(self._uid)
                    
                    # Delete subcollections
                    batch = db.batch()
                    
                    # Nodes
                    for doc in user_ref.collection("nodes").stream():
                        batch.delete(doc.reference)
                    
                    # Edges
                    for doc in user_ref.collection("edges").stream():
                        batch.delete(doc.reference)
                    
                    batch.commit()
                except Exception as e:
                    print(f"Failed to clear knowledge graph in Firestore for user {self._uid}: {e}")

            self._nodes.clear()
            self._edges.clear()
            self._paper_count = 0
            self._concept_count = 0
            self._edge_count = 0
            self._dirty = False

    def _delete_from_firestore(self, node_ids: set, edge_keys: list):
        """Delete specific node/edge documents. Caller must hold the lock.

        flush() only ever upserts, so removals have to be pushed explicitly or
        they reappear on the next _load().
        """
        if self._is_guest() or (not node_ids and not edge_keys):
            return
        try:
            db = self._get_db()
            user_ref = db.collection("users").document(self._uid)
            batch = db.batch()
            op_count = 0

            def _commit_if_full(count):
                # Firestore caps a batch at 500 operations.
                if count >= 500:
                    batch.commit()
                    return db.batch(), 0
                return batch, count

            for node_id in node_ids:
                batch.delete(user_ref.collection("nodes").document(node_id))
                op_count += 1
                batch, op_count = _commit_if_full(op_count)

            for (src, etype, tgt) in edge_keys:
                edge_id = f"{src}_{etype}_{tgt}".replace("/", "_")
                batch.delete(user_ref.collection("edges").document(edge_id))
                op_count += 1
                batch, op_count = _commit_if_full(op_count)

            if op_count > 0:
                batch.commit()
        except Exception as e:
            print(f"Failed to delete graph entities in Firestore for user {self._uid}: {e}")

    def remove_idea_subgraph(self, root_id: str) -> Dict[str, int]:
        """Remove one conversation's IdeaNodes, then garbage-collect orphans.

        A conversation is the root IdeaNode (whose id is the chat/session id)
        plus every IdeaNode that descends from it through `spawned_from`. Paper
        and Concept nodes live in a single shared namespace — one node per
        paper id / concept label, cited by however many conversations — so they
        are dropped only when no surviving IdeaNode can still reach them.

        Returns counts of what was removed.
        """
        with self._lock:
            if root_id not in self._nodes:
                return {"removedNodes": 0, "removedPapers": 0, "removedConcepts": 0, "removedEdges": 0}

            # 1. Collect the conversation's IdeaNodes: the root plus everything
            #    that spawned (transitively) from it. `spawned_from` points
            #    child → parent, so walk it backwards.
            doomed_ideas = {root_id}
            frontier = [root_id]
            while frontier:
                parent = frontier.pop()
                for (src, etype, tgt) in self._edges.keys():
                    if etype == "spawned_from" and tgt == parent and src not in doomed_ideas:
                        doomed_ideas.add(src)
                        frontier.append(src)

            # 2. Whatever a *surviving* IdeaNode can reach is off-limits.
            survivors = [
                nid for nid, attrs in self._nodes.items()
                if attrs.get("type") == "IdeaNode" and nid not in doomed_ideas
            ]
            keep: set = set()
            frontier = list(survivors)
            keep.update(survivors)
            while frontier:
                current = frontier.pop()
                for (src, _etype, tgt) in self._edges.keys():
                    if src == current and tgt not in keep:
                        keep.add(tgt)
                        frontier.append(tgt)

            # 3. Orphans: Paper/Concept nodes no survivor reaches.
            orphans = {
                nid for nid, attrs in self._nodes.items()
                if attrs.get("type") in ("Paper", "Concept") and nid not in keep
            }
            doomed_nodes = doomed_ideas | orphans
            doomed_edges = [
                key for key in self._edges
                if key[0] in doomed_nodes or key[2] in doomed_nodes
            ]

            removed = {
                "removedNodes": len(doomed_ideas),
                "removedPapers": sum(1 for n in orphans if self._nodes[n].get("type") == "Paper"),
                "removedConcepts": sum(1 for n in orphans if self._nodes[n].get("type") == "Concept"),
                "removedEdges": len(doomed_edges),
            }

            for key in doomed_edges:
                del self._edges[key]
            for nid in doomed_nodes:
                del self._nodes[nid]
                self._concept_events.pop(nid, None)

            self._paper_count -= removed["removedPapers"]
            self._concept_count -= removed["removedConcepts"]
            self._edge_count -= removed["removedEdges"]

            self._delete_from_firestore(doomed_nodes, doomed_edges)
            self._mark_dirty()

        return removed

    def prune_orphan_papers(self) -> Dict[str, int]:
        """Remove Paper/Concept nodes that no IdeaNode can reach.

        A paper joins the graph through a `cites` edge from an IdeaNode; a
        concept hangs off a paper. Anything not reachable from some surviving
        IdeaNode is an orphan (e.g. papers ingested before the link_to_node
        rule, or left behind by earlier edits). Also drops any dangling edges
        that touch a removed node. Returns counts of what was removed.
        """
        with self._lock:
            # Everything reachable from any IdeaNode (following src -> tgt edges)
            # is kept; the rest of the Paper/Concept nodes are orphans.
            roots = [
                nid for nid, attrs in self._nodes.items()
                if attrs.get("type") == "IdeaNode"
            ]
            keep: set = set(roots)
            frontier = list(roots)
            while frontier:
                current = frontier.pop()
                for (src, _etype, tgt) in self._edges.keys():
                    if src == current and tgt not in keep:
                        keep.add(tgt)
                        frontier.append(tgt)

            orphans = {
                nid for nid, attrs in self._nodes.items()
                if attrs.get("type") in ("Paper", "Concept") and nid not in keep
            }
            if not orphans:
                return {"removedPapers": 0, "removedConcepts": 0, "removedEdges": 0}

            doomed_edges = [
                key for key in self._edges
                if key[0] in orphans or key[2] in orphans
            ]

            removed = {
                "removedPapers": sum(1 for n in orphans if self._nodes[n].get("type") == "Paper"),
                "removedConcepts": sum(1 for n in orphans if self._nodes[n].get("type") == "Concept"),
                "removedEdges": len(doomed_edges),
            }

            for key in doomed_edges:
                del self._edges[key]
            for nid in orphans:
                del self._nodes[nid]
                self._concept_events.pop(nid, None)

            self._paper_count -= removed["removedPapers"]
            self._concept_count -= removed["removedConcepts"]
            self._edge_count -= removed["removedEdges"]

            self._delete_from_firestore(orphans, doomed_edges)
            self._mark_dirty()

        return removed

    # ------------------------------------------------------------------
    # Node upsert helpers
    # ------------------------------------------------------------------

    def add_idea_node(self, node_id: str, title: str = "", description: str = "", references=None) -> str:
        """Register a canvas IdeaNode in the graph. Idempotent."""
        with self._lock:
            if node_id not in self._nodes:
                self._nodes[node_id] = {
                    "type": "IdeaNode",
                    "title": title,
                    "description": description,
                    "references": references or [],
                }
            else:
                # Keep attrs fresh
                if title:
                    self._nodes[node_id]["title"] = title
                if description:
                    self._nodes[node_id]["description"] = description
                if references is not None:
                    self._nodes[node_id]["references"] = references
            self._mark_dirty()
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
            existing = self._nodes.get(node_id, {})
            is_new = node_id not in self._nodes
            # Merge: incoming non-empty value wins; fall back to existing value
            # so re-ingesting a paper with richer metadata enriches the node
            # without wiping fields that are already populated.
            self._nodes[node_id] = {
                "type": "Paper",
                "title": paper.get("title") or existing.get("title", ""),
                "abstract": paper.get("abstract") or existing.get("abstract", ""),
                "authors": paper.get("authors") or existing.get("authors", []),
                "year": paper.get("year") or existing.get("year"),
                "venue": paper.get("venue") or existing.get("venue", ""),
                "url": paper.get("url") or existing.get("url", ""),
            }
            if is_new:
                self._paper_count += 1
                self._concept_events[node_id] = threading.Event()
            self._mark_dirty()
        return node_id

    def update_node(self, node_id: str, **attrs) -> bool:
        """Merge arbitrary attributes into an existing node. Returns True if the
        node existed and was updated. Used to cache enrichment data (e.g. Exa
        full text) on a Paper node without going through add_paper's whitelist.
        """
        with self._lock:
            if node_id not in self._nodes:
                return False
            self._nodes[node_id].update(attrs)
            self._mark_dirty()
        return True

    def add_concept(self, label: str) -> str:
        """Upsert a Concept node. Returns node id (= label normalised to lowercase)."""
        node_id = f"concept:{label.strip().lower()}"
        with self._lock:
            is_new = node_id not in self._nodes
            self._nodes[node_id] = {"type": "Concept", "label": label.strip()}
            if is_new:
                self._concept_count += 1
            self._mark_dirty()
        return node_id

    # ------------------------------------------------------------------
    # Edge helpers
    # ------------------------------------------------------------------

    def link(self, src_id: str, edge_type: str, tgt_id: str):
        """Add a directed edge. Idempotent. Both endpoints must be known."""
        if edge_type not in VALID_EDGE_TYPES:
            raise ValueError(f"Unknown edge type: {edge_type}")

        with self._lock:
            if src_id not in self._nodes or tgt_id not in self._nodes:
                print(f"WARNING: Attempted to link unknown node(s): {src_id} -> {tgt_id} (Type: {edge_type})")

            key = (src_id, edge_type, tgt_id)
            if key not in self._edges:
                self._edges[key] = None
                self._edge_count += 1
                self._mark_dirty()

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


# ---------------------------------------------------------------------------
# Factory function — cached per-user graph instances
# ---------------------------------------------------------------------------

# Default uid for local single-user mode
DEFAULT_UID = "local_user"

# In-memory cache of graph instances, keyed by UID.
# For guest users (local_user), this keeps the graph alive across requests
# so data accumulates during the session. For authenticated users, it avoids
# redundant Firestore reads on every request.
_graph_cache: Dict[str, UserKnowledgeGraph] = {}
_graph_cache_lock = threading.Lock()


def get_user_graph(uid: str = DEFAULT_UID) -> UserKnowledgeGraph:
    """
    Return the cached UserKnowledgeGraph for the given user.
    Creates and caches a new instance on first access.
    """
    with _graph_cache_lock:
        if uid not in _graph_cache:
            _graph_cache[uid] = UserKnowledgeGraph(uid)
        return _graph_cache[uid]
