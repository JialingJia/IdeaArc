import json
import re
import threading
import concurrent.futures
import arxiv

from services.search_service import fetch_article_abstract, hybrid_search
from services.graph_service import ingest_paper_unified, create_spawned_node
from agents.text_agent import _run_chain, clean_json_string
from agents.dialogue_agent import react_agent
from config.operations import get_session_history

def _dedup_citations(text: str) -> str:
    """Remove duplicate inline citations from LLM output.
    Handles both tagged form (Author, Year)[PAPER:id] and plain (Author, Year).
    Preserves the first occurrence of each citation; strips exact duplicates.
    Also collapses redundant '; ' separators left behind after removal.
    """
    # Match tagged citations first, then plain parenthetical ones
    pattern = re.compile(r'\([^)]+,\s*\d{4}\)(?:\[PAPER:[^\]]+\])?')
    seen = set()
    def _replace(m):
        token = m.group(0)
        if token in seen:
            return ''
        seen.add(token)
        return token
    result = pattern.sub(_replace, text)
    # Clean up orphaned separators like "; ; " or leading/trailing "; "
    result = re.sub(r'(;\s*)+', '; ', result)
    result = re.sub(r';\s*$', '', result.strip())
    return result


def _apa_author_string(authors: list) -> str:
    """Return APA-style author token for inline citations.
    1 author  → "Smith"
    2 authors → "Smith & Jones"
    3+        → "Smith et al."
    """
    def _last(name: str) -> str:
        # "Last, First" → "Last";  "First Last" → keep as-is (OpenAlex display_name)
        parts = name.split(",")
        return parts[0].strip() or name.strip()

    if not authors:
        return "Unknown"
    if len(authors) == 1:
        return _last(authors[0]) or "Unknown"
    if len(authors) == 2:
        return f"{_last(authors[0])} & {_last(authors[1])}"
    return f"{_last(authors[0])} et al."


def _parse_paper_block(block: str) -> dict:
    """Parse a search_papers tool output block into a dict.

    Extracts all fields emitted by the search_papers tool:
        ID, Title, Authors, Year, Venue, URL, Cite as, Abstract
    """
    result = {"id": "", "title": "", "url": "", "abstract": "",
              "authors": [], "year": None, "venue": "", "cite_as": ""}
    for line in block.strip().split("\n"):
        if line.startswith("ID: "):
            result["id"] = line[4:].strip()
        elif line.startswith("Title: "):
            result["title"] = line[7:].strip()
        elif line.startswith("Authors: "):
            raw = line[9:].strip()
            result["authors"] = [a.strip() for a in raw.split(",")] if raw else []
        elif line.startswith("Year: "):
            raw = line[6:].strip()
            result["year"] = int(raw) if raw.isdigit() else None
        elif line.startswith("Venue: "):
            result["venue"] = line[7:].strip()
        elif line.startswith("URL: "):
            result["url"] = line[5:].strip()
        elif line.startswith("Cite as: "):
            result["cite_as"] = line[9:].strip()
        elif line.startswith("Abstract: "):
            result["abstract"] = line[10:].strip()
    return result


def _enrich_with_papers(graph, node_id: str, query: str, max_papers: int = 8):
    """
    Return (abstracts_ctx, refs_text) for a node.
    Reads from the KG first; falls back to ArXiv cold-search if the graph is empty.
    """
    papers = graph.get_papers_for_node(node_id) if node_id else []

    if not papers and query:
        try:
            results = hybrid_search(query, limit=max_papers)
            for r in results:
                # Fix: Use unified ingestion
                ingest_paper_unified(graph, r, link_to_node=node_id)
            papers = graph.get_papers_for_node(node_id)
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
        pid = p.get("id", "")
        authors = p.get("authors") or []
        year = p.get("year")
        author_str = _apa_author_string(authors)
        author_date = f"({author_str}, {year})" if year else f"({author_str})"
        abstracts_parts.append(
            f"[{i}] PaperId: {pid} | Cite as: {author_date}[PAPER:{pid}]\n"
            f"Title: {title}\nAbstract: {abstract}"
        )
        refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts)


def _gap_aware_enrich(graph, node_id_or_list, idea_title: str, idea_description: str, task_context: str, max_new: int = 10, start_index: int = 1, recursion_limit: int = 7):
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
            papers = graph.get_papers_for_node(nid)
            for p in papers:
                if p.get("id") in seen_ids:
                    continue
                # Skip title-only papers: without an abstract the LLM has
                # nothing to cite against, and they pollute the prompt context.
                if len((p.get("abstract") or "").strip()) < 30:
                    continue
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
1. Review the abstract of each existing paper (if any).
2. If the existing papers are insufficient to fully support the new ideas/tasks (especially in a cold start), you MUST use your 'search_papers' tool to find relevant literature.
3. Search Query Guidelines:
   - Use concise, academic keywords and phrases.
   - Avoid conversational filler (e.g., "Find papers about...").
   - Focus on specific technical terminology, methodologies, or theoretical frameworks mentioned in the ideas/context.
   - For multi-domain tasks, formulate separate queries for each domain if needed.
4. After searching, evaluate which papers (new or existing) are most relevant.
5. Your FINAL output MUST be ONLY a JSON list of strings, containing ONLY the IDs of the papers you have explicitly chosen. 
6. DO NOT include example IDs or dummy data. Only include IDs returned by your tools or listed in the 'Existing Papers' section above.

If no relevant papers can be found, return an empty list: [].
"""

    messages = [
        ("system", "You are an expert academic researcher. Your goal is to ground every idea in peer-reviewed literature. Your final response must be ONLY a valid JSON list of strings representing paper IDs."),
        ("human", prompt)
    ]
    
    try:
        active_node_id = node_ids[0] if node_ids else None
        config = {"configurable": {"node_id": active_node_id, "uid": graph.uid}, "recursion_limit": recursion_limit}
        final_state = react_agent.invoke({"messages": messages}, config=config)
        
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

    # Guard against the LangGraph "Sorry, need more steps..." graceful abort.
    # When the agent emits that text instead of a JSON list, parsing succeeds
    # but `selected_ids` ends up as a bogus scalar or a non-list, so normalize.
    if not isinstance(selected_ids, list):
        selected_ids = [p.get("id") for p in existing_papers]

    # ROBUST FALLBACK: if the agent couldn't pick any papers AND the graph had
    # no existing papers for this node, do a single direct hybrid_search so we
    # always return *some* grounded literature for the LLM to cite.
    # This keeps reframe / elaborate / critique / etc. from silently rendering
    # zero citations on cold-start nodes whenever the ReAct agent stalls.
    if not selected_ids and not existing_papers:
        try:
            query = (idea_title or "").strip()
            if task_context:
                # Trim task_context to keep the search query focused.
                query = f"{query} {task_context}".strip()[:300]
            if query:
                print(f"[_gap_aware_enrich] Direct-search fallback. Query: {query[:150]}")
                direct_results = hybrid_search(query, limit=5)
                for p in direct_results[:5]:
                    norm_id = ingest_paper_unified(graph, p, link_to_node=node_ids[0] if node_ids else None)
                    selected_ids.append(norm_id)
        except Exception as search_err:
            print(f"[_gap_aware_enrich] Direct-search fallback failed: {search_err}")

    # Gather selected papers from the graph
    abstracts_parts, refs_parts, paper_ids, refs_structured = [], [], [], []
    for i, pid in enumerate(selected_ids[:8], start=start_index):  # Cap at 8 total for context limits
        node = graph.get_node(pid)
        if node and node.get("type") == "Paper":
            abstract_full = (node.get("abstract", "") or "").strip()
            # Skip title-only paper nodes — nothing citable for the LLM.
            if len(abstract_full) < 30:
                continue
            title = node.get("title", "Unknown")
            abstract = abstract_full[:600]
            venue = node.get("venue", "")
            url = node.get("url", "")
            authors = node.get("authors") or []
            year = node.get("year")

            # If authors are missing, try a live title search to repair the node.
            if not authors and title and title != "Unknown":
                try:
                    fresh = hybrid_search(title, limit=3)
                    for r in fresh:
                        if (r.get("title") or "").lower().strip() == title.lower().strip() and r.get("authors"):
                            graph.add_paper({
                                "id": pid,
                                "title": title,
                                "abstract": node.get("abstract", ""),
                                "authors": r["authors"],
                                "year": r.get("year") or year,
                                "venue": r.get("venue") or venue,
                                "url": r.get("url") or url,
                            })
                            authors = r["authors"]
                            year = r.get("year") or year
                            venue = r.get("venue") or venue
                            url = r.get("url") or url
                            break
                except Exception:
                    pass
            author_str = _apa_author_string(authors)
            author_date = f"({author_str}, {year})" if year else f"({author_str})"

            abstracts_parts.append(
                f"[{i}] PaperId: {pid} | Cite as: {author_date}[PAPER:{pid}]\n"
                f"Title: {title}\nAbstract: {abstract}"
            )
            refs_parts.append(f"[{i}] {title}. {venue}. {url}" if url else f"[{i}] {title}. {venue}.")
            paper_ids.append(pid)
            refs_structured.append({
                "paperId": pid,
                "authors": authors if isinstance(authors, list) else [],
                "year": year if isinstance(year, int) else (int(year) if year and str(year).isdigit() else None),
                "title": title,
                "venue": venue or "",
                "url": url or "",
            })

    return "\n\n".join(abstracts_parts), "\n".join(refs_parts), paper_ids, refs_structured


def _build_paper_section(abs_ctx: str) -> str:
    """
    Build the literature instruction block for LLM prompts.

    When `abs_ctx` is non-empty, returns strict rules requiring the LLM to cite
    inline using APA style followed by the exact paper tag (e.g., `(Author, Year)[PAPER:<paperId>]`) using ONLY paperIds
    from the listing. When `abs_ctx` is empty, returns an explicit "do not
    fabricate" instruction so the LLM doesn't hallucinate plausible-looking
    citations with invented paperIds.
    """
    if abs_ctx:
        return (
            "\n\nRelevant Literature — strict citation rules:\n"
            "1. Cite each paper individually using: (Author, Year)[PAPER:<paperId>] — "
            "copy the exact format from the 'Cite as' hint beside each abstract.\n"
            "2. Place [PAPER:<paperId>] IMMEDIATELY after the closing ')' of the author-year, "
            "with no space, semicolon, or other character between them.\n"
            "3. Do NOT use 'e.g.,' or 'i.e.,' prefixes inside citation parentheticals.\n"
            "4. Do NOT group multiple papers into a single parenthetical like "
            "'(Smith, 2020; Jones, 2021)' — cite each paper separately.\n"
            "5. Do NOT write a bare paper ID like '(openalex:W123)' — always use the "
            "[PAPER:<paperId>] tag format.\n"
            "6. NEVER invent paperIds, author names, or years. "
            "If no listed paper supports a claim, include no citation for it.\n"
            "7. Do NOT use numeric [N] citations. "
            "Do NOT append a references/bibliography list.\n"
            f"{abs_ctx}"
        )
    return (
        "\n\nNo literature was retrieved. Do NOT fabricate any citations, "
        "author names, years, paperIds, or bibliography — write with no "
        "inline citations."
    )


def dispatch_operation(graph, operation, cfg, node_content, selected_text, user_input, context, session_id):
    """
    Main core router for IdeaTracker operations.
    Refactored to integrate proper Knowledge Graph Service methods to prevent
    duplicates, orphaned nodes, and ensure bidirectionality.
    
    Args:
        graph: UserKnowledgeGraph instance for the current user.
        operation: The operation name string.
        cfg: The operation config dict from OPERATION_CONFIG.
        node_content: Dict with 'title' and 'description' of the target node.
        selected_text: The user's selected text (for text operations).
        user_input: Varies per operation.
        context: Additional context dict.
        session_id: Session/node ID.
    """
    # -----------------------------------------------------------------------
    # TEXT operations — distill, elevate, revise
    # -----------------------------------------------------------------------
    if operation == "distill":
        node_id = user_input.get("nodeId", "")
        sub_op = user_input.get("subOperation", "initial") # initial | more_domains | more_concepts
        user_reflection = user_input.get("userReflections", "")
        
        if sub_op == "initial":
            persona = cfg["persona"]
            # Pass 1: Identify domains and initial concepts
            result = _run_chain(
                persona,
                f"User reflections/primary domain focus: {json.dumps(user_reflection)}\n"
                f"Text to strictly modify: {selected_text}"
            )
            try:
                result_map = json.loads(clean_json_string(result))
            except Exception as e:
                print(f"[OperationService] JSON parse failed for distill: {e}")
                return {"output": {"Error": ["Concept extraction failed. Please try again."]}, "refs": "", "paperIds": []}
            
            # Lazy Loading: Return domains immediately without fetching literature
            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "more_domains":
            existing_domains = user_input.get("existingDomains", [])
            new_domains = user_input.get("newDomains", "")
            
            prompt = (
                f"Based on the text: {selected_text}\n"
                f"And the existing distillation domains: {json.dumps(existing_domains)}\n"
            )
            if new_domains:
                prompt += f"The user has specifically requested to explore these domain(s): {new_domains}. You MUST include these requested domains as keys in your response.\n"
            
            prompt += (
                "Suggest 2-3 total NEW distinct research domains (prioritizing the requested ones) and 3 concepts for each. "
                "CRITICAL: Do NOT include any of the existing domains listed above as keys. Only output NEW domain keys. "
                "Output ONLY a strict JSON object with domain keys and concept array values."
            )
            result = _run_chain(cfg["persona"], prompt)
            try:
                result_map = json.loads(clean_json_string(result))
            except (json.JSONDecodeError, ValueError) as e:
                print(f"[distill/more_domains] JSON parse failed: {e}")
                return {"output": {"Error": ["Failed to extract new domains. Please try again."]}, "refs": "", "paperIds": []}
            
            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "more_concepts":
            target_domain = user_input.get("domain", "")
            existing_concepts = user_input.get("existingConcepts", [])
            prompt = (
                f"Based on the text: {selected_text}\n"
                f"The domain '{target_domain}' already has these concepts: {json.dumps(existing_concepts)}.\n"
                f"Suggest 3 MORE concise concepts for this domain that are DIFFERENT from the existing ones. "
                "Output ONLY a flat JSON array of 3 strings."
            )
            result = _run_chain(cfg["persona"], prompt)
            try:
                concepts = json.loads(clean_json_string(result))
            except (json.JSONDecodeError, ValueError) as e:
                print(f"[distill/more_concepts] JSON parse failed: {e}")
                return {"output": {"Error": ["Failed to extract more concepts."]}, "refs": "", "paperIds": []}
            return {"output": {target_domain: concepts}, "refs": "", "paperIds": []}

        elif sub_op == "finalize":
            selected_concepts = user_input.get("selectedConcepts", [])
            append_explanations = user_input.get("appendExplanations", False)
            
            # Target literature search only for the selected concepts
            task_context_str = ", ".join(selected_concepts)
            abs_ctx, refs, p_ids, refs_structured = _gap_aware_enrich(
                graph,
                node_id,
                idea_title=node_content.get('title', ''),
                idea_description=node_content.get('description', ''),
                task_context=f"Grounding these specific extracted concepts: {task_context_str}. Source text: {selected_text}",
                recursion_limit=7
            )
            
            # Link all selected concepts to the KG safely
            for concept in selected_concepts[:10]:
                graph.add_idea_node(node_id)
                concept_id = graph.add_concept(concept[:120])
                graph.link(node_id, "has_concept", concept_id)
            
            # Fetch explanations if requested
            explanations = {}
            if append_explanations:
                paper_section = _build_paper_section(abs_ctx)
                extra_format_rules = (
                    "\n\nADDITIONAL RULES for explanations:\n"
                    "  - Copy the citation format EXACTLY from the 'Cite as:' hint (1 author: 'Smith'; 2 authors: 'Smith & Jones'; 3+: 'Smith et al.').\n"
                    "  - Do NOT wrap citations in bold/italic/markdown (no `**`, no `_`, no `<b>`).\n"
                    "  - Each explanation must be ONE sentence only."
                )
                prompt = (
                    f"Based on the context of '{node_content.get('title')}', "
                    f"provide a one-sentence academic explanation for each of the following concepts: "
                    f"{', '.join(selected_concepts)}."
                    f"{paper_section}{extra_format_rules}\n\n"
                    "Return ONLY a strict JSON object where keys are the concepts and values are the explanation strings."
                )
                from config.operations import OPERATION_CONFIG as _OP_CFG
                result = _run_chain(_OP_CFG["distill-explain"]["persona"], prompt)
                try:
                    explanations = json.loads(clean_json_string(result))
                except:
                    explanations = {term: "" for term in selected_concepts}
            
            return {"output": {"explanations": explanations}, "refs": refs, "paperIds": p_ids, "refsStructured": refs_structured}

    # ELEVATE / REVISE
    elif operation in ("elevate", "revise"):
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        node_id = user_input.get("nodeId", "")

        if operation == "elevate":
            sub_op = user_input.get("subOperation", "initial")
            existing = user_input.get("existingElevations", [])
            
            user_reflections = user_input.get('userReflections', '')
            custom_direction = user_input.get('customDirection', '')
            
            task_ctx = f"Operation: {operation}. User reflections/goals: {json.dumps(user_reflections)}."
            if custom_direction:
                task_ctx += f" Custom direction provided by user: {custom_direction}."
            task_ctx += f" Text to modify: {selected_text}"
            
            if sub_op == "more" and existing:
                task_ctx += f" Avoid repeating these existing suggestions: {json.dumps(existing)}"

            abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
                graph,
                node_id,
                idea_title=node_content.get('title', ''),
                idea_description=node_content.get('description', ''),
                task_context=task_ctx,
                start_index=len(existing) + 1 if sub_op == "more" else 1,
                recursion_limit=7
            )

            paper_section = _build_paper_section(abstracts_ctx)
            
            prompt_content = f"User reflections/goals: {json.dumps(user_reflections)}\n"
            if custom_direction:
                prompt_content += f"User's specific direction: {custom_direction}\n"
            lines = [l.strip() for l in selected_text.split('\n') if l.strip()]
            if len(lines) > 1:
                numbered = '\n'.join(f"{i+1}. {l}" for i, l in enumerate(lines))
                prompt_content += (
                    f"Source concepts (find the unifying thread across ALL of these — "
                    f"do not list or concatenate them, write as cohesive academic prose):\n"
                    f"{numbered}{paper_section}"
                )
            else:
                prompt_content += f"Text to elevate: {selected_text}{paper_section}"
            
            if sub_op == "more" and existing:
                prompt_content += f"\n\nCRITICAL: Provide {count} NEW suggestions that are DIFFERENT from these: {json.dumps(existing)}."

            result = _run_chain(persona, prompt_content)
            result = clean_json_string(result)
            try:
                parsed = json.loads(result)
            except json.JSONDecodeError:
                parsed = [result]
            # Elevate now returns [{label, theme}, ...]; dedup citations only in `theme`.
            # Fall back gracefully if the LLM still emits plain strings.
            deduped = []
            for item in parsed:
                if isinstance(item, dict) and "theme" in item:
                    deduped.append({**item, "theme": _dedup_citations(item["theme"])})
                elif isinstance(item, str):
                    deduped.append(_dedup_citations(item))
                else:
                    deduped.append(item)
            return {"output": deduped, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}
        else:
            # REVISE: No literature enrichment, faster response
            # Include surrounding document content for cohesion-aware revision
            doc_context = node_content.get('description', '')
            doc_section = (
                f"\n\nFull document context (for reference only — revise only the highlighted text):\n{doc_context}"
                if doc_context and doc_context.strip() else ""
            )
            result = _run_chain(
                persona,
                f"User reflections/goals: {json.dumps(user_input.get('userReflections', ''))}\n"
                f"Text to strictly modify: {selected_text}{doc_section}"
            )
            result = clean_json_string(result)
            return {"output": result.strip('"').strip("'"), "refs": "", "paperIds": []}

    # -----------------------------------------------------------------------
    # REGISTER CONCEPT — write user-selected concept to graph after confirm
    # -----------------------------------------------------------------------
    elif operation == "register-concept":
        node_id = user_input.get("nodeId", "")
        concept_label = user_input.get("conceptLabel", "")
        concept_labels = user_input.get("conceptLabels", [])
        
        if concept_label:
            concept_labels.append(concept_label)
            
        if node_id and concept_labels:
            graph.add_idea_node(node_id)
            for label in concept_labels:
                if label:
                    concept_id = graph.add_concept(label)
                    graph.link(node_id, "has_concept", concept_id)
        return {"output": "ok"}

    # -----------------------------------------------------------------------
    # REFRAME — stage 1: generate directions
    # -----------------------------------------------------------------------
    elif operation == "reframe":
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        sub_op = user_input.get("subOperation", "initial")
        existing = user_input.get("existingReframes", [])
        new_domains = user_input.get("newDomains", "")
        
        prompt = f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n"
        if new_domains:
            prompt += f"Target Domains: {new_domains}\n"
        else:
            prompt += "Goal: Suggest diverse, creative repositioning directions across different fields.\n"

        if sub_op == "more" and existing:
            prompt += f"\nCRITICAL: Provide {count} NEW directions that are DIFFERENT from these: {json.dumps(existing)}."

        result = _run_chain(persona, prompt)
        match = re.search(r'\[.*\]', result, re.DOTALL)
        directions = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": directions}

    # -----------------------------------------------------------------------
    # REFRAME-FINALIZE — stage 2: full rewrite
    # -----------------------------------------------------------------------
    elif operation in ("reframe-finalize", "reframe-structured-finalize"):
        selected_direction = context.get("selectedDirection", "")
        parent_id = context.get("nodeId", "") # The front-end passed the original idea ID as nodeId
        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            parent_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context=f"Reframing direction: {selected_direction}",
            recursion_limit=10
        )

        paper_section = _build_paper_section(abstracts_ctx)
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n"
            f"Selected Reframing Direction: {selected_direction}{paper_section}"
        )
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        
        if operation == "reframe-structured-finalize":
            result_json = {
                "title":             result_json.get("title", node_content.get("title", "Reframed Idea")),
                "problem_statement": result_json.get("problem_statement", ""),
                "related_work":      result_json.get("related_work", ""),
                "proposed_solution": result_json.get("proposed_solution", ""),
                "evaluation_plan":   result_json.get("evaluation_plan", ""),
            }
        
        # Knowledge Graph Fix: Properly implement Idea Node Lineage
        if session_id and parent_id:
            create_spawned_node(graph, parent_id, session_id, result_json)

        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # ELABORATE
    # -----------------------------------------------------------------------
    elif operation in ("elaborate", "elaborate-structured"):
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
            return idx, aid, fetch_article_abstract(aid, graph=graph)

        fetched_results = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
            fetched_results = list(executor.map(fetch_and_parse, enumerate(article_ids)))

        fetched_results.sort(key=lambda x: x[0])

        manual_refs_structured = []
        for index, aid, abs_text in fetched_results:
            current_idx = start_idx + index + 1
            lines = abs_text.split("\n")
            source = lines[0].replace("Source: ", "") if lines else aid
            title = lines[1].replace("Title: ", "") if len(lines) > 1 else "Unknown Title"
            url = ""
            for line in lines:
                if line.startswith("URL: "):
                    url = line[5:]
                    break
            abstract_body = "\n".join(lines[2:]).replace("Abstract: ", "")
            abstracts.append(
                f"[{current_idx}] PaperId: {aid} | Cite as: (Unknown)[PAPER:{aid}]\n{abs_text}"
            )
            reference_list.append(f"[{current_idx}] {title}. {source}. {url}" if url else f"[{current_idx}] {title}. {source}.")

            # Fix: Use unified ingestion and correctly link to node
            ingest_paper_unified(graph, {
                "id": aid,
                "title": title,
                "url": url,
                "abstract": abstract_body,
                "authors": [],
                "year": None,
                "venue": source,
            }, link_to_node=node_id if node_id else None)
            manual_refs_structured.append({
                "paperId": aid,
                "authors": [],
                "year": None,
                "title": title,
                "venue": source or "",
                "url": url or "",
            })

        abstracts_context = "\n\n".join(abstracts)
        references_text = "\n".join(reference_list)
        references_final = "\n\n**References:**\n" + references_text

        # Intelligently cherry-pick existing papers using ReAct
        gap_abstracts, gap_refs, gap_paper_ids, gap_refs_structured = _gap_aware_enrich(
            graph,
            node_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context=f"Elaborate based on user motivation: {motivation}. We have also manually selected {len(article_ids)} new articles.",
            start_index=start_idx + len(article_ids) + 1,
            recursion_limit=10
        )

        extra_ctx = f"\n\nPreviously cited relevant papers:\n{gap_abstracts}" if gap_abstracts else ""
        combined_refs = references_text
        if gap_refs:
            combined_refs += "\n" + gap_refs

        # Elaborate always has user-selected abstracts; combined with any gap
        # findings, this is the full citable literature. We still emit the
        # helper's instructions so the LLM knows to cite with paperIds from the
        # Cite as hints and not to invent IDs.
        full_literature_ctx = (abstracts_context + extra_ctx).strip()
        paper_section = _build_paper_section(full_literature_ctx)

        selected_text = user_input.get("selectedText", "").strip()

        # Build the human prompt, optionally anchoring on the highlighted excerpt
        if selected_text:
            human_prompt = (
                f"Idea Title: {node_content.get('title')}\n"
                f"Full Idea Description (for context): {node_content.get('description')}\n"
                f"Highlighted Text to Elaborate (mirror its structure): {selected_text}\n"
                f"User Motivation: {motivation}"
                f"{paper_section}"
            )
        else:
            human_prompt = (
                f"Idea Title: {node_content.get('title')}\n"
                f"Idea Description: {node_content.get('description')}\n"
                f"User Motivation: {motivation}"
                f"{paper_section}"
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

        # Handle structural mapping for proposal mode
        if operation == "elaborate-structured":
            result_json = {
                "title":             result_json.get("title", node_content.get("title", "Elaborated Idea")),
                "problem_statement": result_json.get("problem_statement", ""),
                "related_work":      result_json.get("related_work", ""),
                "proposed_solution": result_json.get("proposed_solution", ""),
                "evaluation_plan":   result_json.get("evaluation_plan", ""),
            }

        all_paper_ids = article_ids + gap_paper_ids
        combined_refs_structured = manual_refs_structured + gap_refs_structured
        return {"output": result_json, "refs": combined_refs, "paperIds": all_paper_ids, "refsStructured": combined_refs_structured}

    # -----------------------------------------------------------------------
    # CRITIQUE
    # -----------------------------------------------------------------------
    elif operation == "critique":
        criteria = user_input  # list of {name, description}
        node_id = context.get("nodeId", "")
        
        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            node_id,
            idea_title=node_content.get("title", ""),
            idea_description=node_content.get("description", ""),
            task_context=f"Critique criteria: {json.dumps(criteria)}",
            recursion_limit=10
        )

        paper_section = _build_paper_section(abstracts_ctx)
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {node_content.get('description')}\n"
            f"User's Criteria:\n{json.dumps(criteria)}{paper_section}"
        )
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\[.*\]', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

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
        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            [parent_id, critique_node_id],
            idea_title=parent_content.get("title", ""),
            idea_description=parent_content.get("description", ""),
            task_context=(
                f"We are revising the idea based on this critique:\n{critique_text}\n"
                f"Your goal is to evaluate existing literature from BOTH the original idea node and the critique node, "
                f"and find any missing literature to resolve these specific critique points."
            ),
            recursion_limit=10
        )

        paper_section = _build_paper_section(abstracts_ctx)

        prompt = (
            f"Original Idea: {parent_content.get('title')} - {parent_content.get('description')}\n\n"
            f"Critique Output to Address:\n{critique_text}\n\n"
            f"Generate an extensively updated, revised version of the Original Idea that directly addresses and resolves the critique output."
            f"{paper_section}"
        )

        result = _run_chain(cfg["persona"], prompt)

        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        print(f"[critique-revise] raw result: {result[:500]}")
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        
        # Knowledge Graph Fix: properly spawned idea node 
        if session_id and parent_id:
            create_spawned_node(graph, parent_id, session_id, result_json)

        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # DIALOGUE SYNTHESIZE (shared conclusion for associate + totb)
    # -----------------------------------------------------------------------
    elif operation in ("associate-synthesize", "think-outside-the-box-synthesize"):
        history = get_session_history(session_id)
        parent_id = session_id # Original idea node

        # 1. Fetch papers ALREADY in the graph for this node (Total Recall)
        gap_abstracts, gap_refs, gap_paper_ids, gap_refs_structured = _gap_aware_enrich(
            graph,
            parent_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context="Synthesizing dialogue results into a revised idea. We want to maintain grounding in existing literature.",
            recursion_limit=10
        )

        # 2. Extract papers discussed ONLY in the chat that aren't already grouped
        chat_abstracts_parts = []
        chat_refs_parts = []
        chat_paper_ids = []
        chat_refs_structured = []
        
        # Start indexing after gap papers
        paper_idx = len(gap_paper_ids)

        for m in history.messages:
            msg_type = getattr(m, "type", "")
            if msg_type == "tool" and getattr(m, "name", "") == "search_papers":
                for paper_block in m.content.split("\n\n---\n\n"):
                    p = _parse_paper_block(paper_block)
                    p_id, p_title, p_url, p_abstract = p["id"], p["title"], p["url"], p["abstract"]

                    if p_id and p_id in gap_paper_ids:
                        continue  # Already caught by gap_aware_enrich

                    if p_title:
                        paper_idx += 1
                        norm_id = ingest_paper_unified(graph, {
                            "id": p_id or p_url or p_title,
                            "title": p_title,
                            "url": p_url,
                            "abstract": p_abstract,
                            "authors": [],
                            "venue": "Academic Search"
                        })
                        # Prefer the pre-built Cite as hint; fall back to
                        # reconstructing from authors/year; final fallback is (Unknown).
                        p_cite_as = p.get("cite_as", "")
                        if not p_cite_as:
                            p_authors = p.get("authors") or []
                            p_year = p.get("year")
                            author_token = _apa_author_string(p_authors) if p_authors else "Unknown"
                            p_cite_as = (
                                f"({author_token}, {p_year})[PAPER:{norm_id}]"
                                if p_year else f"({author_token})[PAPER:{norm_id}]"
                            )
                        elif f"[PAPER:{norm_id}]" not in p_cite_as:
                            # Cite as line uses the original ID; patch to norm_id
                            p_cite_as = re.sub(r'\[PAPER:[^\]]+\]', f'[PAPER:{norm_id}]', p_cite_as)
                        chat_abstracts_parts.append(
                            f"[{paper_idx}] PaperId: {norm_id} | Cite as: {p_cite_as}\nTitle: {p_title}\nAbstract: {p_abstract[:600]}"
                        )
                        chat_refs_parts.append(f"[{paper_idx}] {p_title}. Academic Search. {p_url}" if p_url else f"[{paper_idx}] {p_title}. Academic Search.")
                        chat_refs_structured.append({
                            "paperId": norm_id,
                            "authors": p.get("authors") or [],
                            "year": p.get("year"),
                            "title": p_title,
                            "venue": p.get("venue") or "Academic Search",
                            "url": p_url or "",
                        })
                        if norm_id not in chat_paper_ids:
                            chat_paper_ids.append(norm_id)

        # 3. Combine everything
        full_abstracts_ctx = (gap_abstracts + "\n\n" + "\n\n".join(chat_abstracts_parts)).strip()
        full_refs_text = (gap_refs + "\n" + "\n".join(chat_refs_parts)).strip()
        all_paper_ids = list(set(gap_paper_ids + chat_paper_ids))

        formatted_messages = []
        for m in history.messages:
            if getattr(m, "type", "") in ("human", "ai"):
                content = m.content if isinstance(m.content, str) else ""
                content = content.replace("<think>", "").replace("</think>", "").strip()
                if content:
                    formatted_messages.append(f"{m.type}: {content}")

        formatted_chat = "\n".join(formatted_messages)
        paper_section = _build_paper_section(full_abstracts_ctx)

        result = _run_chain(
            "You are an expert academic writer tasked with producing a HEAVILY REVISED version of an original idea "
            "by deeply integrating the key insights, themes, and directions that emerged from a dialogue. "
            "RULES:\n"
            "1. The dialogue is the PRIMARY source of transformation. Mine it for new angles, cross-disciplinary connections, and concrete directions.\n"
            "2. Do NOT simply paraphrase the original idea. The final description must substantively reflect what was explored in the conversation.\n"
            "3. Write the description using simple, clear, and easy-to-understand language into paragraphs.\n"
            "4. Follow the literature/citation instructions that appear in the prompt below (they differ depending on whether any papers were retrieved).\n"
            "5. Return a strict JSON object with 'title' and 'description' keys ONLY. Do NOT include markdown fences.",
            f"Original Idea: {node_content.get('title')} - {node_content.get('description')}\n\n"
            f"Dialogue History (use these insights heavily to revise the idea):\n{formatted_chat}{paper_section}"
        )
        
        print(f"[associate-synthesize] raw LLM result (first 500 chars): {result[:500]}")
        # Strip <think>...</think> blocks before JSON extraction, as Qwen3 may embed them
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\{.*\}', result, re.DOTALL)
        try:
            result_json = json.loads(match.group(0) if match else clean_json_string(result))
        except (json.JSONDecodeError, ValueError) as e:
            print(f"[associate-synthesize] JSON parse failed: {e}\nRaw result: {result}")
            raise ValueError(f"Synthesis produced invalid JSON. Raw output: {result[:300]}")
        print(f"[associate-synthesize] parsed result_json: {result_json}")
        
        # Lineage
        if session_id and parent_id:
            create_spawned_node(graph, parent_id, session_id, result_json)
        
        combined_refs_structured = list(gap_refs_structured) + chat_refs_structured
        return {"output": result_json, "refs": full_refs_text, "paperIds": all_paper_ids, "refsStructured": combined_refs_structured}
    # -----------------------------------------------------------------------
    # DISTILL-EXPLAIN — generate concise definitions for selected concepts
    # -----------------------------------------------------------------------
    elif operation == "distill-explain":
        concept_terms = user_input.get("concept_terms", [])
        if not concept_terms:
            return {"output": {}}
        
        prompt = (
            f"Based on the context of the idea '{node_content.get('title')}', "
            f"provide a one-sentence academic explanation for each of the following concepts: "
            f"{', '.join(concept_terms)}. "
            "Return ONLY a strict JSON object where keys are the concepts and values are the explanations."
        )
        result = _run_chain(cfg["persona"], prompt)
        try:
            explanations = json.loads(clean_json_string(result))
        except:
            explanations = {term: "" for term in concept_terms}
        
        return {"output": explanations}
    elif operation in ("associate-seed", "think-outside-the-box-seed"):
        existing_seeds = user_input.get("existingSeeds", []) if isinstance(user_input, dict) else []
        prompt = (
            f"Original Idea: {node_content.get('title')}\n"
            f"Description: {node_content.get('description')}\n"
        )
        if existing_seeds:
            prompt += (
                f"CRITICAL: The following suggestions have already been shown to the user. "
                f"You MUST NOT repeat or rephrase any of them. Provide 3 completely different suggestions:\n"
                + "\n".join(f"- {s}" for s in existing_seeds) + "\n"
            )
        result = _run_chain(cfg["persona"], prompt)
        try:
            seeds = json.loads(clean_json_string(result))
        except:
            # LLM sometimes returns one JSON array per line instead of a single combined array.
            # Extract every quoted string from any JSON array found in the result.
            seeds = re.findall(r'"((?:[^"\\]|\\.)*)"', result)
            if not seeds:
                seeds = ["Could this be applied to a completely different domain?", "What is the most fragile assumption here?", "How would a non-expert perceive this problem?"]
        return {"output": seeds}
    else:
        raise ValueError(f"No dispatch handler for operation: {operation}")