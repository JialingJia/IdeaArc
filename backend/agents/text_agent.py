import re
import json
import os
from langchain_openai import ChatOpenAI
from langchain_core.messages import SystemMessage, HumanMessage
from langchain_core.output_parsers import StrOutputParser

# ---------------------------------------------------------------------------
# Base LLM
# ---------------------------------------------------------------------------
llm = ChatOpenAI(
    model="Qwen3-32B-SC",
    api_key=os.environ.get("LITELLM_API_KEY"),
    base_url="https://ai.tejas.tacc.utexas.edu/v1",
    temperature=0.7
)

# ---------------------------------------------------------------------------
# Utility: run a simple (non-agent) LLM chain
# ---------------------------------------------------------------------------
def _run_chain(system_prompt: str, human_prompt: str, **kwargs) -> str:
    # Use message objects directly — avoids ChatPromptTemplate parsing
    # `{key}` in human_prompt as template variables (breaks when human_prompt
    # contains JSON with curly braces like {"name": ...}).
    messages = [SystemMessage(content=system_prompt), HumanMessage(content=human_prompt)]
    result = llm.invoke(messages)
    return StrOutputParser().invoke(result)

# ---------------------------------------------------------------------------
# Utility: json cleanup
# ---------------------------------------------------------------------------
def clean_json_string(s: any) -> str:
    if not isinstance(s, str):
        try:
            return json.dumps(s)
        except:
            return str(s)
    s = s.strip()
    if s.startswith("```json"):
        s = s[7:]
    elif s.startswith("```"):
        s = s[3:]
    if s.endswith("```"):
        s = s[:-3]
    return s.strip()

# ---------------------------------------------------------------------------
# Citation Extraction & Alignment
# ---------------------------------------------------------------------------
def _filter_and_renumber_refs(output_obj, refs_text: str):
    """
    Parses the LLM output_obj for inline citations [N].
    Filters the full refs_text to only include used citations,
    renumbers them sequentially from [1], and updates output_obj to match.
    """
    if not refs_text or not refs_text.strip():
        return output_obj, refs_text
        
    # 1. Parse existing refs into a dict: map old_idx -> ref_str
    old_refs_dict = {}
    for line in refs_text.splitlines():
        match = re.search(r'^\[(\d+)\]\s+(.*)', line.strip())
        if match:
            old_refs_dict[int(match.group(1))] = match.group(2)
            
    if not old_refs_dict:
        return output_obj, refs_text

    used_indices = []
    
    def extract_indices(text):
        # Allow formats like [1], [1, 2], [1, 2, 3], and markdown links like [1](url) or [1, 2](url)
        for m in re.finditer(r'\[([\d\s,]+)\](?:[^\(]|\(http[^\)]+\))?', text):
            nums = re.findall(r'\d+', m.group(1))
            for num_str in nums:
                idx = int(num_str)
                if idx in old_refs_dict and idx not in used_indices:
                    used_indices.append(idx)

    def traverse_and_extract(obj, key=None):
        if key == "abstractsContext":
            return
        if isinstance(obj, dict):
            for k, v in obj.items():
                traverse_and_extract(v, k)
        elif isinstance(obj, list):
            for item in obj:
                traverse_and_extract(item, key)
        elif isinstance(obj, str):
            extract_indices(obj)

    traverse_and_extract(output_obj)
    
    used_indices.sort()
    
    # 3. Build a replacement map
    old_to_new = {old_idx: new_idx for new_idx, old_idx in enumerate(used_indices, start=1)}
    
    def replace_indices(text):
        def replacer(match):
            full_match = match.group(0)
            inner = match.group(1)
            link_part = match.group(2) or "" # catches the (url) part if it exists
            
            # Handle [1, 2] or [1],[2]
            nums = re.findall(r'\d+', inner)
            valid_nums = []
            for num_str in nums:
                old_num = int(num_str)
                if old_num in old_to_new:
                    valid_nums.append(str(old_to_new[old_num]))
            
            if not valid_nums:
                # Return bracketed content if it was likely NOT a citation but just brackets
                return full_match
            
            new_inner = ", ".join(valid_nums)
            leading_space = " " if full_match.startswith(" ") else ""
            return f"{leading_space}[{new_inner}]{link_part}"
            
        # Match optionally a space before, then the brackets
        # Updated regex to be more greedy with brackets but careful about markdown links
        return re.sub(r' ?\[([\d\s,]+)\](\(http[^\)]+\))?', replacer, text)

    def traverse_and_replace(obj, key=None):
        if key == "abstractsContext":
            return obj
        if isinstance(obj, dict):
            return {k: traverse_and_replace(v, k) for k, v in obj.items()}
        elif isinstance(obj, list):
            return [traverse_and_replace(item, key) for item in obj]
        elif isinstance(obj, str):
            return replace_indices(obj)
        else:
            return obj

    new_output = traverse_and_replace(output_obj)
    
    new_refs_blocks = []
    for old_idx in used_indices:
        new_idx = old_to_new[old_idx]
        new_refs_blocks.append(f"[{new_idx}] {old_refs_dict[old_idx]}")
        
    return new_output, "\n".join(new_refs_blocks)
