import json
import re
import uuid
from knowledge_graph import canvas_graph
from services.graph_service import create_spawned_node, ingest_paper_unified
from agents.text_agent import llm
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.output_parsers import StrOutputParser
from services.search_service import hybrid_search

def clean_json_string(s: str) -> str:
    s = s.strip()
    if s.startswith("```json"):
        s = s[7:]
    elif s.startswith("```"):
        s = s[3:]
    if s.endswith("```"):
        s = s[:-3]
    return s.strip()

def extract_transcript_from_html(html: str) -> str:
    """
    Parses ChatGPT's new 'Flight' / React Router streaming format to extract the conversation.
    Uses a broad collection strategy to find message objects in the hydration pool.
    """
    # 1. Find the streamController.enqueue call containing the conversation data
    start_marker = 'window.__reactRouterContext.streamController.enqueue("'
    idx = html.find(start_marker)
    if idx == -1:
        start_marker = 'window.__reactRouterContext.streamController.enqueue(new TextEncoder().encode("'
        idx = html.find(start_marker)
        
    if idx == -1:
        return ""

    content_start = idx + len(start_marker)
    i = content_start
    while i < len(html):
        if html[i] == '"' and html[i-1] != '\\':
            break
        i += 1
    
    if i >= len(html):
        return ""
        
    m = html[content_start:i]
    try:
        # Decode the escaped JS string
        decoded = m.encode().decode('unicode_escape')
        data_array = json.loads(decoded)
        
        # Broad Collector Logic
        # 1. Map roles to indices
        role_indices = {}
        for idx, item in enumerate(data_array):
            if item == "user": role_indices[idx] = "USER"
            if item == "assistant": role_indices[idx] = "ASSISTANT"
            
        messages = []
        
        # 2. Find all objects that have a link to a role index
        # These are 'author' objects.
        author_indices = {}
        for idx, item in enumerate(data_array):
            if isinstance(item, dict):
                for v in item.values():
                    if v in role_indices:
                        author_indices[idx] = role_indices[v]
                        break
        
        # 3. Find message objects pointing to an author index
        for item in data_array:
            if isinstance(item, dict):
                role = None
                for v in item.values():
                    if v in author_indices:
                        role = author_indices[v]
                        break
                
                if role:
                    # This is likely a message object
                    text = ""
                    create_time = 0
                    
                    # Search for content / parts in its referenced objects
                    for v in item.values():
                        if isinstance(v, int) and 0 <= v < len(data_array):
                            target = data_array[v]
                            # Look for 'parts' or text content
                            if isinstance(target, dict):
                                for cv in target.values():
                                    if isinstance(cv, int) and 0 <= cv < len(data_array):
                                        # Recursively check for lists of strings
                                        list_obj = data_array[cv]
                                        if isinstance(list_obj, list):
                                            for p_idx in list_obj:
                                                if isinstance(p_idx, int) and 0 <= p_idx < len(data_array):
                                                    val = data_array[p_idx]
                                                    if isinstance(val, str): text += val
                            
                            # Also look for timestamps
                            curr_val = data_array[v]
                            if isinstance(curr_val, (int, float)) and curr_val > 1000000000:
                                create_time = curr_val
                    
                    if text.strip():
                        messages.append((create_time, role, text))

        if messages:
            messages.sort(key=lambda x: x[0])
            seen = set()
            unique_lines = []
            for _, role, content in messages:
                # Basic de-duplication as flight chunks can overlap
                msg_hash = f"{role}:{content[:100]}"
                if msg_hash not in seen:
                    unique_lines.append(f"[{role}]: {content}")
                    seen.add(msg_hash)
            return "\n\n".join(unique_lines)

    except Exception as e:
        print(f"Error extracting flight transcript: {e}")
        
    return ""

def import_chatgpt_trajectory(transcript: str) -> dict:
    """
    Takes a raw ChatGPT transcript, runs it through an LLM to extract a sequence of nodes,
    autolabels them with valid scaffoldTypes, and ingests them into the knowledge graph.
    """
    prompt = ChatPromptTemplate.from_messages([
        ("system", 
         "You are an academic knowledge extractor. Carefully read the following conversation between a user and an AI. "
         "Identify the core evolution of the idea being discussed.\n"
         "Extract a chronological structured trajectory of 3 to 6 major 'Knowledge Nodes'. "
         "Each node MUST represent a significant refinement, pivot, or new concept introduced in the chat.\n\n"
         "CRITICAL: You MUST autolabel each extracted node with a 'scaffoldType' that best describes HOW the idea evolved at that step. "
         "You may ONLY choose from the following exact strings (case-sensitive):\n"
         "- distill\n- elevate\n- reframe\n- elaborate\n- critique\n- revise\n- associate\n- think-outside-the-box\n\n"
         "If specific peer-reviewed academic papers or articles are mentioned to support a node, include them in a 'references' list (title/url).\n\n"
         "Return ONLY a strict JSON array of objects, where each object has:\n"
         "- 'title' (string, short summary of the stage)\n"
         "- 'description' (string, the detailed idea content for this stage)\n"
         "- 'scaffoldType' (string, MUST be one of the exact valid options listed above)\n"
         "- 'references' (array of strings, optional)"
        ),
        ("human", f"Transcript for analysis:\n\n{transcript[:15000]}") # Cap length to avoid token limits
    ])
    
    chain = prompt | llm | StrOutputParser()
    result_str = chain.invoke({})
    
    match = re.search(r'\[.*\]', result_str, re.DOTALL)
    if not match:
        raise ValueError("Failed to extract JSON array from LLM response.")
        
    extracted_nodes = json.loads(clean_json_string(match.group(0)))
    
    if not isinstance(extracted_nodes, list) or len(extracted_nodes) == 0:
        raise ValueError("LLM did not return a valid list of nodes.")
        
    snap = canvas_graph.checkpoint()
    
    created_node_ids = []
    parent_id = None
    
    for i, node_data in enumerate(extracted_nodes):
        node_id = str(uuid.uuid4())
        
        title = node_data.get("title", f"Imported Idea {i+1}")
        description = node_data.get("description", "")
        # Enforce valid scaffoldType
        raw_type = node_data.get("scaffoldType", "revise").lower().replace("_", "-").replace(" ", "-")
        valid_types = {"distill", "elevate", "reframe", "elaborate", "critique", "revise", "associate", "think-outside-the-box"}
        scaffold_type = raw_type if raw_type in valid_types else "revise"
        
        # Inject scaffoldType into HTML description so rendering handles it (or just rely on the graph prop if UI supports it)
        # However, UI currently looks at `extraData.scaffoldType` when applying content.
        # Since we are creating nodes directly in backend, we must ensure Node data in React gets it.
        # The frontend fetches the graph. Wait, frontend IdeaNode renders `data.scaffoldType`.
        # To pass `scaffoldType` to the graph, we need to ensure `add_idea_node` stores it, or we return the data to frontend.
        # Currently, `add_idea_node` takes title/description. It doesn't formally store scaffoldType in the graph.
        # Let's add it to the description HTML as a data attribute, or just let frontend handle it from the return payload.
        # Best approach: Return the full constructed node objects to frontend to render directly, 
        # while adding basic versions to backend graph.
        
        # Actually, `add_idea_node` in graph sets attrs... let's just let it be a standard node in graph.
        canvas_graph.add_idea_node(node_id, title=title, description=f"<p>{description}</p>")
        
        if parent_id:
            canvas_graph.link(node_id, "spawned_from", parent_id)
            
        # Handle References
        refs = node_data.get("references", [])
        paper_ids = []
        for ref in refs:
            # Try to search or just ingest as a manual citation
            if len(ref) > 5:
                # Do a quick hybrid search if it looks like a real paper title
                search_res = hybrid_search(ref, limit=1)
                if search_res:
                    p_id = ingest_paper_unified(search_res[0], link_to_node=node_id)
                    paper_ids.append(p_id)
                else:
                    # Fallback ingest
                    p_id = ingest_paper_unified({
                        "id": f"imported_{uuid.uuid4().hex[:8]}",
                        "title": ref,
                        "venue": "Imported Reference"
                    }, link_to_node=node_id)
                    paper_ids.append(p_id)
                    
        # Add to return list so frontend can render them immediately with exact layout
        created_node_ids.append({
            "id": node_id,
            "title": title,
            "description": f"<p>{description}</p>",
            "scaffoldType": scaffold_type,
            "parentId": parent_id,
            "paperIds": paper_ids
        })
        
        parent_id = node_id
        
    delta = canvas_graph.delta_since(snap)
    return {
        "status": "ok",
        "graphDelta": delta,
        "nodes": created_node_ids
    }
