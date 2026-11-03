import re
import json
import os
# from langchain_openai import ChatOpenAI
from langchain_aws import ChatBedrock
from langchain_core.messages import SystemMessage, HumanMessage
from langchain_core.output_parsers import StrOutputParser

# ---------------------------------------------------------------------------
# Base LLM
# ---------------------------------------------------------------------------
# OpenAI configuration (commented out)
# llm = ChatOpenAI(
#     model="Qwen3-32B",
#     api_key=os.environ.get("LITELLM_API_KEY"),
#     base_url="https://ai.tejas.tacc.utexas.edu/v1",
#     temperature=0.7
# )

# Testing models from Bedrock (us-east-2):
# 1. deepseek.v3.2 (DeepSeek)
# 2. openai.gpt-oss-120b-1:0 (OpenAI)
# 3. qwen.qwen3-next-80b-a3b (Qwen)
# 4. minimax.minimax-m2 (MiniMax)
# 5. anthropic.claude-haiku-4-5-20251001-v1:0
llm = ChatBedrock(
    # model_id="deepseek.v3.2",
    # model_id="openai.gpt-oss-120b-1:0",
    # model_id="qwen.qwen3-next-80b-a3b",
    # model_id="us.anthropic.claude-haiku-4-5-20251001-v1:0",
    # model_id="us.anthropic.claude-sonnet-4-6",
    model_id="us.anthropic.claude-sonnet-5-5",
    region_name=os.environ.get("AWS_DEFAULT_REGION", "us-east-2"),
    beta_use_converse_api=True,
    max_tokens=8192,
    # Sonnet 5.5 rejects `temperature` (deprecated for this model); restore it
    # only when switching back to an older model above.
    # model_kwargs={"temperature": 0.7}
)

# ---------------------------------------------------------------------------
# Utility: run a simple (non-agent) LLM chain
# ---------------------------------------------------------------------------
# _NO_HYPHEN_RULE = (
#     "\n\nSTYLE: Do NOT use hyphens or dashes (-, –, —) anywhere in your natural-language "
#     "writing. Rephrase hyphenated compounds as separate words or reworded phrases (e.g. "
#     "'peer reviewed' not 'peer-reviewed'; 'sub concepts' becomes 'smaller concepts'), and "
#     "replace any dash punctuation with commas, parentheses, or separate sentences. This rule "
#     "applies to prose only; leave identifiers, code, URLs, and existing reference/paper IDs unchanged."
# )

# Universal rules appended to every system prompt. Personas should NOT repeat these.
_LANGUAGE_RULE = (
    "\n\nLANGUAGE: Use simple, clear, easy-to-understand language. Do not write long sentences."
)
_NO_THINK_RULE = (
    "\n\nOUTPUT: Do NOT output <think> tags or your internal reasoning; "
    "return only the final answer."
)


def _run_chain(system_prompt: str, human_prompt: str, status: str = "Writing the response…", **kwargs) -> str:
    # Surface the generation phase in the frontend loading indicators. Imported
    # lazily to keep this module importable standalone (e.g. eval harness).
    # Helper calls that are not the final answer pass their own `status`.
    try:
        from services.status_bus import emit_status
        emit_status(status)
    except Exception:
        pass
    # Use message objects directly — avoids ChatPromptTemplate parsing
    # `{key}` in human_prompt as template variables (breaks when human_prompt
    # contains JSON with curly braces like {"name": ...}).
    system_prompt = f"{system_prompt}{_LANGUAGE_RULE}{_NO_THINK_RULE}"
    messages = [SystemMessage(content=system_prompt), HumanMessage(content=human_prompt)]
    result = llm.invoke(messages)
    raw_content = StrOutputParser().invoke(result)
    print(f"[_run_chain] Raw result: {raw_content[:500]}...") # Log first 500 chars
    return raw_content

# ---------------------------------------------------------------------------
# Utility: json cleanup
# ---------------------------------------------------------------------------
def clean_json_string(s: any) -> str:
    if not isinstance(s, str):
        try:
            return json.dumps(s)
        except:
            return str(s)
    
    # 1. Strip common reasoning blocks & internal control tags
    s = re.sub(r'<think>.*?</think>', '', s, flags=re.DOTALL)
    s = re.sub(r'<reasoning>.*?</reasoning>', '', s, flags=re.DOTALL)
    s = re.sub(r'<thought>.*?</thought>', '', s, flags=re.DOTALL)
    s = re.sub(r'<[^>]*DSML[^>]*>', '', s)
    s = re.sub(r'<[^>]*DSML[^>\s]*', '', s)
    
    # 2. Try to find the JSON block (matching greedily from the first { or [)
    match = re.search(r'(\{.*\}|\[.*\])', s, re.DOTALL)
    if match:
        cleaned = match.group(0).strip()
        print(f"[clean_json_string] Cleaned result (first 100 chars): {cleaned[:100]}...")
        return cleaned
        
    # 3. Fallback
    cleaned = s.strip()
    if cleaned.startswith("```json"):
        cleaned = cleaned[7:]
    elif cleaned.startswith("```"):
        cleaned = cleaned[3:]
    if cleaned.endswith("```"):
        cleaned = cleaned[:-3]
    
    cleaned = cleaned.strip()
    print(f"[clean_json_string] Fallback cleaned result (first 100 chars): {cleaned[:100]}...")
    return cleaned


def parse_llm_json(raw: any, expect: type = None):
    """Parse JSON from an LLM response, tolerant of common malformations.

    LLMs routinely emit prose that is *almost* JSON: an unescaped quote inside a
    string value (e.g. a description that literally says the "reformulation
    checklist"), a stray trailing comma, or literal newlines. Strict json.loads
    then dies with errors like `Expecting ',' delimiter`, dropping the whole
    result. We first try a strict parse of the cleaned string, then fall back to
    json_repair, which repairs those cases instead of losing the output.

    `expect` optionally asserts the top-level type (dict or list); if the repair
    yields the wrong type it is treated as a failure so callers still see None.
    """
    cleaned = clean_json_string(raw)
    try:
        parsed = json.loads(cleaned)
    except (json.JSONDecodeError, ValueError) as e:
        print(f"[parse_llm_json] strict parse failed ({e}); attempting repair")
        try:
            from json_repair import repair_json
        except ImportError:
            print("[parse_llm_json] json_repair not installed; re-raising")
            raise
        parsed = repair_json(cleaned, return_objects=True)
        # repair_json returns "" when it cannot recover anything; try the raw
        # (unclipped) text once more in case clean_json_string over-trimmed.
        if parsed == "" or parsed is None:
            parsed = repair_json(str(raw), return_objects=True)
        if parsed == "" or parsed is None:
            raise ValueError(f"json_repair could not recover JSON from: {cleaned[:200]}")
        print("[parse_llm_json] recovered JSON via json_repair")

    if expect is not None and not isinstance(parsed, expect):
        raise ValueError(
            f"parse_llm_json expected {expect.__name__}, got {type(parsed).__name__}"
        )
    return parsed

# ---------------------------------------------------------------------------
# Citation Extraction & Alignment
# ---------------------------------------------------------------------------
def _filter_cited_refs(output_obj, refs_structured):
    """
    Scan the LLM output_obj for `[PAPER:<paperId>]` tokens.
    Return refs_structured filtered to only paperIds actually cited.
    If none are cited, return refs_structured unchanged (don't silently drop).
    The output_obj text is left unchanged — the frontend strips the trailers
    during rendering.
    """
    if not refs_structured:
        return output_obj, refs_structured

    cited_ids = set()

    def scan(obj, key=None):
        if key == "abstractsContext":
            return
        if isinstance(obj, dict):
            for k, v in obj.items():
                scan(v, k)
        elif isinstance(obj, list):
            for item in obj:
                scan(item, key)
        elif isinstance(obj, str):
            for m in re.finditer(r'\[PAPER:([^\]\s]+)\]', obj):
                cited_ids.add(m.group(1).strip())

    scan(output_obj)

    if not cited_ids:
        return output_obj, refs_structured

    filtered = [r for r in refs_structured if r.get("paperId") in cited_ids]
    if not filtered:
        return output_obj, refs_structured
    return output_obj, filtered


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

    # If no citations were found in the output (e.g. LLM skipped citing or used indices that
    # don't match the refs), fall back to returning ALL refs so they are not silently lost.
    if not used_indices:
        return output_obj, refs_text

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
