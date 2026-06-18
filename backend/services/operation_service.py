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


def _strip_cite_tags(text: str) -> str:
    """Strip <cite> HTML elements but keep their visible text.
    Prevents LLMs from seeing data-paper-id attributes and reproducing
    citation IDs for papers absent from their provided literature context.
    """
    if not text:
        return text
    return re.sub(r'<cite[^>]*>(.*?)</cite>', r'\1', text, flags=re.DOTALL)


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
Description: {_strip_cite_tags(idea_description)}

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
    # This keeps frame / elaborate / critique / infer / etc. from silently rendering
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
    # SUGGEST — propose scaffolding annotations across the document
    # -----------------------------------------------------------------------
    if operation == "suggest_scaffolds":
        valid_types = {"frame", "distill", "elaborate", "synthesize", "critique", "infer"}
        document = node_content.get("description", "") or selected_text
        exclude_texts = user_input.get("excludeTexts", []) if isinstance(user_input, dict) else []

        prompt = f"Document:\n{document}\n\n"
        if exclude_texts:
            prompt += (
                "AVOID suggesting these spans (already shown). Find DIFFERENT opportunities:\n"
                f"{json.dumps(exclude_texts)}\n\n"
            )
        prompt += "Return the JSON array of suggestions now."

        result = _run_chain(cfg["persona"], prompt)
        try:
            items = json.loads(clean_json_string(result))
            if not isinstance(items, list):
                items = []
        except Exception as e:
            print(f"[suggest_scaffolds] JSON parse failed: {e}")
            items = []

        suggestions = []
        for idx, it in enumerate(items):
            if not isinstance(it, dict):
                continue
            text = (it.get("selectedText") or "").strip()
            ftype = (it.get("functionType") or "").strip().lower()
            rationale = (it.get("rationale") or "").strip()
            expected = (it.get("expectedOutcome") or "").strip()
            config = it.get("config")
            if not isinstance(config, dict):
                config = {}
            try:
                priority = int(it.get("priority"))
            except (TypeError, ValueError):
                priority = idx + 1  # fall back to model's emission order
            if text and ftype in valid_types:
                suggestions.append({
                    "selectedText": text,
                    "functionType": ftype,
                    "rationale": rationale,
                    "expectedOutcome": expected,
                    "priority": priority,
                    "config": config,
                })
        suggestions.sort(key=lambda s: s["priority"])
        return {"output": suggestions, "refs": "", "paperIds": []}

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

        elif sub_op == "theoretical_taxonomy":
            taxonomy_persona = (
                "You are an expert in academic research frameworks and theoretical literature. "
                "Given a concept or term, identify whether well-established, peer-reviewed theoretical "
                "taxonomies or classification frameworks exist for it. "
                "Return a JSON object where each key is 'Framework Name (Author(s), Year)' and the value "
                "is an array of the named sub-types or categories defined by that framework. "
                "Only include frameworks that are genuinely well-known and cited in the literature. "
                "If no well-known theoretical taxonomy exists for this concept, return an empty JSON object {}. "
                "Return ONLY the JSON object — no markdown, no preamble, no explanation."
            )
            result = _run_chain(taxonomy_persona, f"Concept: {selected_text}")
            try:
                result_map = json.loads(clean_json_string(result))
                if not isinstance(result_map, dict):
                    result_map = {}
            except Exception as e:
                print(f"[distill/theoretical_taxonomy] JSON parse failed: {e}")
                result_map = {}
            return {"output": result_map, "refs": "", "paperIds": []}

        elif sub_op == "more_domains":
            existing_domains = user_input.get("existingDomains", [])
            new_domains = user_input.get("newDomains", "")
            
            prompt = (
                f"Based on the text: {selected_text}\n"
                f"And the existing distillation domains: {json.dumps(existing_domains)}\n"
            )
            if new_domains:
                prompt += f"The user has specifically requested to explore this domain: {new_domains}. You MUST include this requested domain as a key in your response.\n"
            
            prompt += (
                "Suggest 3 sub-concepts under user suggested domain. "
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
                f"Suggest 3 MORE sub-concepts for this domain that are DIFFERENT from the existing ones. "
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
            theoretical_frameworks = user_input.get("theoreticalFrameworks", {})

            # Separate theory-grounded concepts from LLM-suggested ones
            concept_to_framework: dict[str, str] = {}
            for framework_name, subtypes in theoretical_frameworks.items():
                for subtype in subtypes:
                    if subtype in selected_concepts:
                        concept_to_framework[subtype] = framework_name
            theory_concepts = [c for c in selected_concepts if c in concept_to_framework]
            regular_concepts = [c for c in selected_concepts if c not in concept_to_framework]

            # Literature enrichment (used for regular concepts' explanations)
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

            from config.operations import OPERATION_CONFIG as _OP_CFG
            explanations = {}

            if append_explanations:
                # Theory-grounded concepts: return canonical definitions from the framework
                if theory_concepts:
                    lines = [
                        "For each concept below, provide its canonical one-sentence academic definition "
                        "exactly as established in the referenced theoretical framework. "
                        "Do NOT situate it in any broader context — return only the definition the framework gives it. "
                        "Return ONLY a strict JSON object mapping concept names to definition strings."
                    ]
                    for concept in theory_concepts:
                        lines.append(f'- "{concept}" from {concept_to_framework[concept]}')
                    theory_result = _run_chain(_OP_CFG["distill-explain"]["persona"], "\n".join(lines))
                    try:
                        explanations.update(json.loads(clean_json_string(theory_result)))
                    except Exception:
                        for c in theory_concepts:
                            explanations[c] = ""

                # Regular concepts: context-situated explanations grounded in literature
                if regular_concepts:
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
                        f"{', '.join(regular_concepts)}."
                        f"{paper_section}{extra_format_rules}\n\n"
                        "Return ONLY a strict JSON object where keys are the concepts and values are the explanation strings."
                    )
                    result = _run_chain(_OP_CFG["distill-explain"]["persona"], prompt)
                    try:
                        explanations.update(json.loads(clean_json_string(result)))
                    except Exception:
                        for c in regular_concepts:
                            explanations[c] = ""

            return {"output": {"explanations": explanations}, "refs": refs, "paperIds": p_ids, "refsStructured": refs_structured}

    # REVISE — refine highlighted text, no literature enrichment
    elif operation == "revise":
        persona = cfg["persona"].format(count=cfg["output_count"])
        doc_context = _strip_cite_tags(node_content.get('description', ''))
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
    # FRAME (problem construction) — pre-generate alternative framings
    # -----------------------------------------------------------------------
    elif operation == "frame":
        count = cfg["output_count"]
        persona = cfg["persona"].format(count=count)
        sub_op = user_input.get("subOperation", "initial")
        existing = user_input.get("existingFramings", [])

        prompt = (
            f"Rough research idea:\n"
            f"Title: {node_content.get('title')}\n"
            f"Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
        )
        if selected_text:
            prompt += f"Focus on this highlighted portion: {selected_text}\n"
        if sub_op == "more" and existing:
            prompt += f"\nCRITICAL: Provide {count} NEW framings that are DIFFERENT from these: {json.dumps(existing)}."

        result = _run_chain(persona, prompt)
        match = re.search(r'\[.*\]', result, re.DOTALL)
        try:
            framings = json.loads(match.group(0) if match else clean_json_string(result))
        except (json.JSONDecodeError, ValueError) as e:
            print(f"[frame] JSON parse failed: {e}")
            return {"output": [], "refs": "", "paperIds": [], "refsStructured": []}
        return {"output": framings, "refs": "", "paperIds": [], "refsStructured": []}

    # -----------------------------------------------------------------------
    # FRAME-FINALIZE — write structured problem statement from selected framing
    # -----------------------------------------------------------------------
    elif operation == "frame-finalize":
        selected_framing = context.get("selectedFraming", "")
        framing_type = context.get("framingType", "")
        refinement = context.get("refinement", "")
        node_id = context.get("nodeId", "")
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""

        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            node_id,
            idea_title=node_content.get('title', ''),
            idea_description=node_content.get('description', ''),
            task_context=f"Constructing a problem statement using a '{framing_type}' framing: {selected_framing}",
            recursion_limit=7
        )

        paper_section = _build_paper_section(abstracts_ctx)
        prior_section = f"\n\nPrior Pipeline Results (additional context):\n{prior_outputs}" if prior_outputs else ""
        refinement_section = f"\nUser refinement guidance: {refinement}" if refinement else ""

        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
            f"Selected Problem Framing ({framing_type}): {selected_framing}"
            f"{refinement_section}"
            f"{prior_section}"
            f"{paper_section}"
        )
        result = _run_chain(cfg["persona"].format(count=1), prompt)
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # SYNTHESIZE — combine concepts across annotations into a novel construct
    # -----------------------------------------------------------------------
    elif operation == "synthesize":
        source_annotations = user_input.get("sourceAnnotations", [])
        direction = user_input.get("direction", "")
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""

        # Build a human-readable description of each source annotation
        source_blocks = []
        for idx, src in enumerate(source_annotations, start=1):
            ftype = src.get("functionType", "")
            stext = src.get("selectedText", "")
            opts = src.get("options")
            cfg_src = src.get("config", {})
            block = f"Source {idx} [{ftype}] on text: \"{stext}\"\n"
            if ftype == "distill" and isinstance(opts, dict):
                # options is a domain -> [concepts] map; prefer selected concepts if present
                selected = cfg_src.get("selectedConcepts", []) if isinstance(cfg_src, dict) else []
                if selected:
                    block += f"  Selected concepts: {', '.join(selected)}\n"
                else:
                    for domain, concepts in list(opts.items())[:4]:
                        if isinstance(concepts, list):
                            block += f"  {domain}: {', '.join(concepts)}\n"
            elif ftype == "frame" and isinstance(opts, list):
                sel_idx = cfg_src.get("selectedIndex", 0) if isinstance(cfg_src, dict) else 0
                if 0 <= sel_idx < len(opts):
                    framing = opts[sel_idx].get("framing", "") if isinstance(opts[sel_idx], dict) else ""
                    if framing:
                        block += f"  Problem framing: {framing}\n"
            elif ftype == "elaborate":
                block += "  (Literature-grounded elaboration of this concept)\n"
            elif ftype == "critique":
                block += "  (Critical evaluation of this idea)\n"
            source_blocks.append(block)

        sources_text = "\n".join(source_blocks) if source_blocks else "None provided."
        direction_section = f"\nSynthesis direction: {direction}" if direction else ""
        prior_section = f"\n\nPrior Pipeline Results (additional context):\n{prior_outputs}" if prior_outputs else ""

        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Target concept to synthesize around: {selected_text}\n\n"
            f"Source annotations to combine:\n{sources_text}"
            f"{direction_section}"
            f"{prior_section}"
        )
        result = _run_chain(cfg["persona"].format(count=1), prompt)
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": "", "paperIds": [], "refsStructured": []}

    # -----------------------------------------------------------------------
    # INFER — generate research questions / hypotheses / methodology / contributions
    # -----------------------------------------------------------------------
    elif operation == "infer":
        inference_type = user_input.get("inferenceType", "research_questions")
        direction = user_input.get("direction", "")
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""
        node_id = context.get("nodeId", "")

        inference_labels = {
            "research_questions": (
                "exactly 3 research questions, numbered RQ1-RQ3. Each MUST be a single "
                "interrogative sentence ending in '?', empirically answerable, naming the "
                "specific variables or relationship under study. You MAY open with 1-2 "
                "sentences of grounding context (especially if the idea is underspecified), "
                "but the three questions are the required output and must always appear"
            ),
            "hypotheses": (
                "exactly 3 hypotheses, numbered H1-H3. Each MUST be a declarative, falsifiable "
                "prediction stating a directional relationship between an independent and a "
                "dependent variable (e.g., 'X increases/reduces Y'), followed by one sentence "
                "of rationale. You MAY open with 1-2 sentences of grounding context, but the "
                "three hypotheses are the required output and must always appear"
            ),
            "methodology": "a concise research methodology and study design",
            "contributions": "the concise theoretical, empirical, and practical contributions",
        }
        inference_label = inference_labels.get(inference_type, inference_labels["research_questions"])

        # Literature grounding only for research questions and hypotheses
        needs_literature = inference_type in ("research_questions", "hypotheses")
        if needs_literature:
            abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
                graph,
                node_id,
                idea_title=node_content.get('title', ''),
                idea_description=node_content.get('description', ''),
                task_context=f"Generating {inference_label} for this idea. {direction}",
                recursion_limit=7
            )
            paper_section = _build_paper_section(abstracts_ctx)
        else:
            refs_text, paper_ids, refs_structured = "", [], []
            paper_section = ""

        direction_section = f"\nFocus direction: {direction}" if direction else ""
        prior_section = f"\n\nPrior Pipeline Results (use as the primary context):\n{prior_outputs}" if prior_outputs else ""
        target_section = f"\nFocus on this portion: {selected_text}" if selected_text else ""

        prompt = (
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}"
            f"{target_section}"
            f"{direction_section}"
            f"{prior_section}"
            f"{paper_section}"
        )
        result = _run_chain(cfg["persona"].format(inference_label=inference_label), prompt)
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\{.*\}', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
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
            authors = []
            year = None
            url = ""
            abstract_lines = []
            in_abstract = False
            for line in lines:
                if in_abstract:
                    abstract_lines.append(line)
                elif line.startswith("Authors: "):
                    raw = line[9:].strip()
                    authors = [a.strip() for a in raw.split(",")] if raw else []
                elif line.startswith("Year: "):
                    raw = line[6:].strip()
                    year = int(raw) if raw.isdigit() else None
                elif line.startswith("URL: "):
                    url = line[5:].strip()
                elif line.startswith("Abstract: "):
                    abstract_lines.append(line[10:])
                    in_abstract = True
            abstract_body = "\n".join(abstract_lines)

            author_str = _apa_author_string(authors)
            author_date = f"({author_str}, {year})" if year else f"({author_str})"

            abstracts.append(
                f"[{current_idx}] PaperId: {aid} | Cite as: {author_date}[PAPER:{aid}]\n{abs_text}"
            )
            reference_list.append(f"[{current_idx}] {title}. {source}. {url}" if url else f"[{current_idx}] {title}. {source}.")

            # Fix: Use unified ingestion and correctly link to node
            ingest_paper_unified(graph, {
                "id": aid,
                "title": title,
                "url": url,
                "abstract": abstract_body,
                "authors": authors,
                "year": year,
                "venue": source,
            }, link_to_node=node_id if node_id else None)
            manual_refs_structured.append({
                "paperId": aid,
                "authors": authors,
                "year": year,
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
        clean_desc = _strip_cite_tags(node_content.get('description', ''))
        prior_outputs = user_input.get("priorStepOutputs", "").strip() if isinstance(user_input, dict) else ""
        prior_section = f"\n\nPrior Pipeline Results (use as additional context for elaboration):\n{prior_outputs}" if prior_outputs else ""
        if selected_text:
            human_prompt = (
                f"Idea Title: {node_content.get('title')}\n"
                f"Full Idea Description (for context): {clean_desc}\n"
                f"Highlighted Text to Elaborate (mirror its structure): {selected_text}\n"
                f"User Motivation: {motivation}"
                f"{prior_section}"
                f"{paper_section}"
            )
        else:
            human_prompt = (
                f"Idea Title: {node_content.get('title')}\n"
                f"Idea Description: {clean_desc}\n"
                f"User Motivation: {motivation}"
                f"{prior_section}"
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
        # Accept criteria either as a bare list or as a dict with a 'criteria' key
        if isinstance(user_input, dict):
            criteria = user_input.get("criteria", [])
            prior_outputs = user_input.get("priorStepOutputs", "").strip()
        else:
            criteria = user_input  # backward-compat: bare list
            prior_outputs = ""
        node_id = context.get("nodeId", "")

        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            node_id,
            idea_title=node_content.get("title", ""),
            idea_description=node_content.get("description", ""),
            task_context=(
                "Find literature that reveals the current state of the art and any open gaps "
                "relevant to evaluating this idea against the following criteria, so we can judge "
                f"whether the idea closes those gaps. Criteria: {json.dumps(criteria)}"
            ),
            recursion_limit=10
        )

        paper_section = _build_paper_section(abstracts_ctx)
        prior_section = f"\nPrior Pipeline Results (additional context):\n{prior_outputs}" if prior_outputs else ""
        result = _run_chain(
            cfg["persona"].format(count=1),
            f"Idea Title: {node_content.get('title')}\n"
            f"Idea Description: {_strip_cite_tags(node_content.get('description', ''))}\n"
            f"User's Criteria:\n{json.dumps(criteria)}{prior_section}{paper_section}\n\n"
            "For each criterion: first use the retrieved literature to pinpoint the relevant gap in "
            "existing work, then assess whether this idea addresses that gap and what remains missing."
        )
        result = re.sub(r'<think>.*?</think>', '', result, flags=re.DOTALL).strip()
        match = re.search(r'\[.*\]', result, re.DOTALL)
        result_json = json.loads(match.group(0) if match else clean_json_string(result))
        return {"output": result_json, "refs": refs_text, "paperIds": paper_ids, "refsStructured": refs_structured}

    # -----------------------------------------------------------------------
    # CRITIQUE REVISE (iterate on idea using critique suggestions)
    # -----------------------------------------------------------------------
    elif operation == "critique-revise":
        critique_text = _strip_cite_tags(node_content.get("description", ""))
        critique_node_id = context.get("nodeId", "")
        parent_id = context.get("parentId", "")
        parent_content = context.get("parentContent", {})
        clean_parent_desc = _strip_cite_tags(parent_content.get("description", ""))

        # Use ReAct agent to selectively pick papers and fetch new ones if needed.
        # We look at both the original parent idea's papers AND any papers attached to the critique itself.
        abstracts_ctx, refs_text, paper_ids, refs_structured = _gap_aware_enrich(
            graph,
            [parent_id, critique_node_id],
            idea_title=parent_content.get("title", ""),
            idea_description=clean_parent_desc,
            task_context=(
                f"We are revising the idea based on this critique:\n{critique_text}\n"
                f"Your goal is to evaluate existing literature from BOTH the original idea node and the critique node, "
                f"and find any missing literature to resolve these specific critique points."
            ),
            recursion_limit=10
        )

        paper_section = _build_paper_section(abstracts_ctx)

        prompt = (
            f"Original Idea: {parent_content.get('title')} - {clean_parent_desc}\n\n"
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
    else:
        raise ValueError(f"No dispatch handler for operation: {operation}")