import json
import re
import threading
import concurrent.futures
import arxiv

from knowledge_graph import canvas_graph
from services.search_service import fetch_article_abstract, hybrid_search
from services.graph_service import ingest_paper_unified, create_spawned_node
from agents.text_agent import _run_chain, clean_json_string
from agents.dialogue_agent import react_agent
from config.operations import get_session_history

def _enrich_with_papers(node_id: str, query: str, max_papers: int = 8):
    """
    Return (abstracts_ctx, refs_text) for a node.
    Reads from the KG first; falls back to ArXiv cold-search if the graph is empty.
    """
    papers = canvas_graph.get_papers_for_node(node_id) if node_id else []

    if not papers and query:
        try:
            results = hybrid_search(query, limit=max_papers)
            for r in results:
                # Fix: Use unified ingestion
                ingest_paper_unified(r, link_to_node=node_id)
            papers = canvas_graph.get_papers_for_node(node_id)
        except Exception as e:
            print(f"_enrich_with_papers OpenAlex/ArXiv search failed: {e}")

    if not papers:
        return "", ""

    abstracts_parts, refs_parts = [], []
    for i, p in enumerate(papers[:max_papers], start=1):
        title = p.get("title", "Unknown")
        abstract = (p.get("abstract", "") or "")[:600]
        venue = p.get("venue", "")
        url = p.get("url", "")
        abstracts_parts.append(f"[{i}] Title: {title}\nAbstract: {abstract}")
        refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts)


def _gap_aware_enrich(node_id_or_list, idea_title: str, idea_description: str, task_context: str, max_new: int = 2):
    """
    Intelligent search: Uses a ReAct agent to evaluate existing KG papers,
    decide which ones are relevant, and use tools to find new ones if needed.
    Returns (abstracts_ctx, refs_text, paper_ids) combining explicitly selected existing and new papers.
    """
    node_ids = [node_id_or_list] if isinstance(node_id_or_list, str) else (node_id_or_list or [])
    
    all_existing = []
    seen_ids = set()
    for nid in node_ids:
        if nid:
            papers = canvas_graph.get_papers_for_node(nid)
            for p in papers:
                if p.get("id") not in seen_ids:
                    all_existing.append(p)
                    seen_ids.add(p.get("id"))
    
    existing_papers = all_existing
    
    formatted_existing = []
    for p in existing_papers:
        formatted_existing.append(f"ID: {p.get('id')}\nTitle: {p.get('title')}\nAbstract: {p.get('abstract')}")
    
    existing_text = "\n\n---\n\n".join(formatted_existing) if formatted_existing else "None"

    prompt = f"""You are an expert academic researcher. 
Your goal is to carefully review existing literature and determine if we need to search for new academic papers to support a specific task.
You are evaluating papers for this new idea:
Title: {idea_title}
Description: {idea_description}

Task Context: {task_context}

Existing Papers from the parent idea:
{existing_text}

Instructions:
1. Review the abstract of each existing paper. Note its ID.
2. If the existing papers are insufficient for the new task context, use your 'search_papers' tool to find more. The tool will return papers with their IDs.
3. Your FINAL output MUST be ONLY a JSON list of strings, containing ONLY the IDs of the papers you have explicitly chosen to carry over or import to the new idea. 
If you found new papers using the tool, and they are relevant, include their IDs. If existing papers are relevant, include their IDs. If a paper is not relevant, DO NOT include its ID.

Example output:
["openalex:W123456", "arxiv:2401.0001", "s2:123456"]
"""

    messages = [
        ("system", "You are an expert academic researcher. Your final response must be ONLY a valid JSON list of strings representing paper IDs."),
        ("human", prompt)
    ]
    
    print(f"[_gap_aware_enrich] Invoking ReAct agent with {len(existing_papers)} existing papers...")
    selected_ids = []
    try:
        final_state = react_agent.invoke({"messages": messages})
        final_msg = final_state["messages"][-1]
        result = final_msg.content if isinstance(final_msg.content, str) else ""
        
        # Parse JSON list from result
        match = re.search(r'\[.*\]', result, re.DOTALL)
        if match:
            selected_ids = json.loads(match.group(0))
        else:
            selected_ids = json.loads(clean_json_string(result))
            
        print(f"[_gap_aware_enrich] LLM selected IDs: {selected_ids}")
            
    except Exception as e:
        print(f"[_gap_aware_enrich] Agent failed: {e}")
        # Fallback to just including all existing papers if parsing/agent fails to not break the flow
        selected_ids = [p.get("id") for p in existing_papers]

    # Gather selected papers from the graph
    abstracts_parts, refs_parts, paper_ids = [], [], []
    for pid in selected_ids[:8]:  # Cap at 8 total for context limits
        if pid in canvas_graph._nodes and canvas_graph._nodes[pid].get("type") == "Paper":
            p = canvas_graph._nodes[pid]
            title = p.get("title", "Unknown")
            abstract = (p.get("abstract", "") or "")[:600]
            venue = p.get("venue", "")
            url = p.get("url", "")
            
            abstracts_parts.append(f"Title: {title}\nAbstract: {abstract}")
            refs_parts.append(f"{title}. {venue}. {url}" if url else f"{title}. {venue}.")
            paper_ids.append(pid)

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts), paper_ids


def dispatch_operation(operation, cfg, node_content, selected_text, user_input, context, session_id):
    """
    Main core router for IdeaTracker operations.
    Refactored to integrate proper Knowledge Graph Service methods to prevent
    duplicates, orphaned nodes, and ensure bidirectionality.
    """
    # -----------------------------------------------------------------------
    # TEXT operations — distill, elevate, revise
    # -----------------------------------------------------------------------
    if operation in ("distill", "elevate", "revise"):
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        node_id = user_input.get("nodeId", "")
        
        abstracts_ctx, refs_text, paper_ids = _gap_aware_enrich(
            node_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context=f"Operation: {operation}. User reflections/goals: {json.dumps(user_input.get('userReflections', ''))}. Text to modify: {selected_text}"
        )
        
        paper_section = f"\n\nRelevant Literature (use these to inform your response if helpful):\n{abstracts_ctx}" if abstracts_ctx else ""

        result = _run_chain(
            persona,
            f"User reflections/goals: {json.dumps(user_input.get('userReflections', ''))}\n"
            f"Text to strictly modify: {selected_text}{paper_section}"
        )
        result = clean_json_string(result)
        
        if operation in ("distill", "elevate"):
            try:
                parsed = json.loads(result)
            except json.JSONDecodeError:
                parsed = [result]
            return {"output": parsed, "refs": refs_text, "paperIds": paper_ids}
        else:
            return {"output": result.strip('"').strip("'"), "refs": refs_text, "paperIds": paper_ids}

    # -----------------------------------------------------------------------
    # REGISTER CONCEPT — write user-selected concept to graph after confirm
    # -----------------------------------------------------------------------
    elif operation == "register-concept":
        node_id = user_input.get("nodeId", "")
        concept_label = user_input.get("conceptLabel", "")
        if node_id and concept_label:
            canvas_graph.add_idea_node(node_id)
            concept_id = canvas_graph.add_concept(concept_label)
            canvas_graph.link(node_id, "has_concept", concept_id)
        return {"output": "ok"}


    # -----------------------------------------------------------------------
    # REFRAME — stage 1: generate directions
    # -----------------------------------------------------------------------
    elif operation == "reframe":
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        current_domain = user_input.get("currentDomain", "")
        new_domains = user_input.get("newDomains", "")
        result = _run_chain(
            persona,
            f"Idea: {node_content.get('title')} - {node_content.get('description')}\n"
            f"Current Domain: {current_domain}\nNew Domains: {new_domains}"
        )
        match = re.search(r'\[.*\]', result, re.DOTALL)
        directions = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": directions}

    # -----------------------------------------------------------------------
    # REFRAME-FINALIZE — stage 2: full rewrite
    # -----------------------------------------------------------------------
    elif operation == "reframe-finalize":
        selected_direction = context.get("selectedDirection", "")
        parent_id = context.get("nodeId", "") # The front-end passed the original idea ID as nodeId
        abstracts_ctx, refs_text, paper_ids = _gap_aware_enrich(
            parent_id, 
            idea_title=node_content.get('title', ''), 
            idea_description=node_content.get('description', ''),
            task_context=f"Reframing direction: {selected_direction}"
        )
        
        paper_section = f"\n\nRelevant Literature (cite with [N] where appropriate):\n{abstracts_ctx}" if abstracts_ctx else ""
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n"
            f"Selected Reframing Direction: {selected_direction}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        
        # Knowledge Graph Fix: Properly implement Idea Node Lineage
        if session_id and parent_id:
            create_spawned_node(parent_id, session_id, result_json)
            
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids}

    # -----------------------------------------------------------------------
    # ELABORATE
    # -----------------------------------------------------------------------
    elif operation == "elaborate":
        article_ids = user_input.get("articleIds", [])
        motivation = user_input.get("motivation", "")
        prev_context = context.get("abstractsContext", {})

        abstracts = []
        reference_list = []
        start_idx = prev_context.get("count", 0)
        if prev_context.get("abstracts"):
            abstracts.append(prev_context["abstracts"])
        if prev_context.get("references"):
            reference_list.append(prev_context["references"])

        node_id = context.get("nodeId", "")

        def fetch_and_parse(index_aid):
            idx, aid = index_aid
            return idx, aid, fetch_article_abstract(aid)

        fetched_results = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
            fetched_results = list(executor.map(fetch_and_parse, enumerate(article_ids)))
        
        fetched_results.sort(key=lambda x: x[0])

        for index, aid, abs_text in fetched_results:
            current_idx = start_idx + index + 1
            abstracts.append(f"[{current_idx}] {abs_text}")
            lines = abs_text.split("\n")
            source = lines[0].replace("Source: ", "") if lines else aid
            title = lines[1].replace("Title: ", "") if len(lines) > 1 else "Unknown Title"
            url = ""
            for line in lines:
                if line.startswith("URL: "):
                    url = line[5:]
                    break
            abstract_body = "\n".join(lines[2:]).replace("Abstract: ", "")
            reference_list.append(f"[{current_idx}] {title}. {source}. {url}" if url else f"[{current_idx}] {title}. {source}.")
            
            # Fix: Use unified ingestion and correctly link to node
            ingest_paper_unified({
                "id": aid,
                "title": title,
                "url": url,
                "abstract": abstract_body,
                "authors": [],
                "year": None,
                "venue": source,
            }, link_to_node=node_id if node_id else None)

        abstracts_context = "\n\n".join(abstracts)
        references_text = "\n".join(reference_list)
        references_final = "\n\n**References:**\n" + references_text

        # Intelligently cherry-pick existing papers using ReAct
        gap_abstracts, gap_refs, gap_paper_ids = _gap_aware_enrich(
            node_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context=f"Elaborate based on user motivation: {motivation}. We have also manually selected {len(article_ids)} new articles."
        )

        extra_ctx = f"\n\nPreviously cited relevant papers:\n{gap_abstracts}" if gap_abstracts else ""
        combined_refs = references_text
        if gap_refs:
            combined_refs += "\n" + gap_refs

        human_prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {node_content.get('description')}\n"
            f"User Motivation: {motivation}\n"
            f"New Literature Abstracts:\n{abstracts_context}{extra_ctx}"
        )
        result = _run_chain(cfg["persona"].format(count=1), human_prompt)
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))

        if isinstance(result_json, dict) and "description" in result_json:
            result_json["abstractsContext"] = {
                "abstracts": abstracts_context,
                "references": combined_refs,
                "count": start_idx + len(article_ids),
            }
            
        all_paper_ids = article_ids + gap_paper_ids
        return {"output": result_json, "refs": combined_refs, "paperIds": all_paper_ids}

    # -----------------------------------------------------------------------
    # CRITIQUE
    # -----------------------------------------------------------------------
    elif operation == "critique":
        criteria = user_input  # list of {name, description}
        node_id = context.get("nodeId", "")
        
        abstracts_ctx, refs_text, paper_ids = _gap_aware_enrich(
            node_id, 
            idea_title=node_content.get("title", ""),
            idea_description=node_content.get("description", ""),
            task_context=f"Critique criteria: {json.dumps(criteria)}"
        )
        
        paper_section = f"\n\nRelevant Literature (cite with [N] to support specific critiques):\n{abstracts_ctx}" if abstracts_ctx else ""
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {node_content.get('description')}\n"
            f"User's Criteria:\n{json.dumps(criteria)}{paper_section}"
        )
        match = re.search(r'\[.*\]', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids}

    # -----------------------------------------------------------------------
    # CRITIQUE REVISE (iterate on idea using critique suggestions)
    # -----------------------------------------------------------------------
    elif operation == "critique-revise":
        critique_text = node_content.get("description", "")
        critique_node_id = context.get("nodeId", "")
        parent_id = context.get("parentId", "")
        parent_content = context.get("parentContent", {})
        
        # Use ReAct agent to selectively pick papers and fetch new ones if needed.
        # We look at both the original parent idea's papers AND any papers attached to the critique itself.
        abstracts_ctx, refs_text, paper_ids = _gap_aware_enrich(
            [parent_id, critique_node_id],
            idea_title=parent_content.get("title", ""),
            idea_description=parent_content.get("description", ""),
            task_context=(
                f"We are revising the idea based on this critique:\n{critique_text}\n"
                f"Your goal is to evaluate existing literature from BOTH the original idea node and the critique node, "
                f"and find any missing literature to resolve these specific critique points."
            )
        )
        
        paper_section = f"\n\nRelevant Literature (maintain [N] citations where appropriate):\n{abstracts_ctx}" if abstracts_ctx else ""

        prompt = (
            f"Original Idea: {parent_content.get('title')} - {parent_content.get('description')}\n\n"
            f"Critique Output to Address:\n{critique_text}\n\n"
            f"Generate an extensively updated, revised version of the Original Idea that directly addresses and resolves the critique output."
            f"{paper_section}\n\n"
            f"Always include inline [N] citations for any literature you use from the provided relevant literature."
        )

        result = _run_chain(cfg["persona"], prompt)

        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        print(f"[critique-revise] raw result: {result[:500]}")
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        
        # Knowledge Graph Fix: properly spawned idea node 
        if session_id and parent_id:
            create_spawned_node(parent_id, session_id, result_json)
            
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids}

    # -----------------------------------------------------------------------
    # DIALOGUE SYNTHESIZE (shared conclusion for associate + totb)
    # -----------------------------------------------------------------------
    elif operation in ("associate-synthesize", "think-outside-the-box-synthesize"):
        history = get_session_history(session_id)

        # Build chat history text (human + AI only, skip tool messages)
        formatted_parts = []
        abstracts_parts = []
        refs_parts = []
        paper_idx = 0

        for m in history.messages:
            msg_type = getattr(m, "type", "")
            # Parse papers from search_papers tool results
            if msg_type == "tool" and getattr(m, "name", "") == "search_papers":
                for paper_block in m.content.split("\n\n---\n\n"):
                    lines = paper_block.strip().split("\n")
                    p_title, p_url, p_abstract = "", "", ""
                    for line in lines:
                        if line.startswith("Title: "):
                            p_title = line[7:]
                        elif line.startswith("URL: "):
                            p_url = line[5:]
                        elif line.startswith("Abstract: "):
                            p_abstract = line[10:]
                    if p_title:
                        paper_idx += 1
                        abstracts_parts.append(
                            f"[{paper_idx}] Title: {p_title}\nAbstract: {p_abstract[:600]}"
                        )
                        venue = "Semantic Scholar"
                        refs_parts.append(
                            f"[{paper_idx}] {p_title}. {venue}. {p_url}"
                        )
            elif msg_type in ("human", "ai"):
                content = m.content if isinstance(m.content, str) else ""
                content = content.replace("<think>", "").replace("</think>", "").strip()
                if content:
                    formatted_parts.append(f"{msg_type}: {content}")

        formatted = "\n".join(formatted_parts)
        abstracts_ctx = "\n\n".join(abstracts_parts)
        refs_text = "\n".join(refs_parts)

        paper_section = (
            f"\n\nPapers discussed in this dialogue (cite inline as [N]):\n{abstracts_ctx}"
            if abstracts_ctx else ""
        )
        result = _run_chain(
            "You are an expert academic editor. Synthesize the original idea "
            "and the ensuing dialogue into a final, revised idea. "
            "If papers were discussed, you MUST include inline [N] citations in the description. "
            "Return a strict JSON object with 'title' and 'description' keys only. "
            "Do NOT include markdown fences around the JSON.",
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
            f"Dialogue History:\n{formatted}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        
        # Knowledge Graph Fixes integrated into Agent logic
        parent_id = context.get('nodeId', '')
        if session_id and parent_id:
            # 1. Properly initialize the session_id node spawned from its root
            create_spawned_node(parent_id, session_id, result_json)
        
        discussed_paper_ids = []
        for m in history.messages:
            if getattr(m, "type", "") == "tool" and getattr(m, "name", "") == "search_papers":
                for paper_block in m.content.split("\n\n---\n\n"):
                    lines = paper_block.strip().split("\n")
                    p_title, p_url, p_abstract = "", "", ""
                    for line in lines:
                        if line.startswith("Title: "): p_title = line[7:]
                        elif line.startswith("URL: "): p_url = line[5:]
                        elif line.startswith("Abstract: "): p_abstract = line[10:]
                    
                    if p_title:
                        # Re-ingest (normalized) so the graph definitely has it!
                        # We pass the full p_url as id if available so normalize_paper_id can handle DOIs
                        norm_id = ingest_paper_unified({
                            "id": p_url if p_url else p_title, 
                            "title": p_title,
                            "url": p_url,
                            "abstract": p_abstract,
                            "authors": [],
                            "year": None,
                            "venue": "Academic Search"
                        })
                        if norm_id not in discussed_paper_ids:
                            discussed_paper_ids.append(norm_id)
        
        return {"output": result_json, "refs": refs_text, "paperIds": discussed_paper_ids}

    else:
        raise ValueError(f"No dispatch handler for operation: {operation}")
