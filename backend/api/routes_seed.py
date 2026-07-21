"""Seed endpoints for the ChatGPT scaffold extension.

These are the ONLY server-side calls the extension makes. Each reuses an existing
persona from OPERATION_CONFIG to generate the small option set a scaffold needs
before the user can configure it (framings, a domain map, or starter prompts),
then returns plain JSON. Deliberately stripped of everything the full /api/agent
path does: no knowledge graph, no paper retrieval, no session store, no graph
deltas. Execution of the scaffold itself happens later, in the user's own ChatGPT
thread — never here.

Mirrors the prompt assembly of the corresponding branches in
services/operation_service.py (frame ~L788, decompose ~L620, *-seed personas) so
the seeds match what the main app produces.
"""

import json
import re
from flask import Blueprint, request, jsonify

from config.operations import OPERATION_CONFIG
from agents.text_agent import _run_chain, clean_json_string

seed_bp = Blueprint('seed_bp', __name__)


def _idea_text(data: dict) -> str:
    """Assemble the 'idea to work on' block from the request body."""
    title = (data.get('title') or '').strip()
    idea = (data.get('idea') or data.get('description') or '').strip()
    focus = (data.get('focus') or data.get('selectedText') or '').strip()
    lines = []
    if title:
        lines.append(f"Title: {title}")
    lines.append(f"Idea: {idea}")
    if focus:
        lines.append(f"Focus on this portion: {focus}")
    return "\n".join(lines)


def _parse_array(result: str):
    match = re.search(r'\[.*\]', result, re.DOTALL)
    return json.loads(match.group(0) if match else clean_json_string(result))


def _parse_object(result: str):
    match = re.search(r'\{.*\}', result, re.DOTALL)
    return json.loads(match.group(0) if match else clean_json_string(result))


def _derive_seed_tag(text: str, words: int = 4) -> str:
    """Short label from a full seed sentence when the model omitted a 'tag'."""
    parts = (text or "").strip().split()
    tag = " ".join(parts[:words]).rstrip(".,;:!?—-")
    return tag or (text or "").strip()


def _collect_tagged(result: str) -> list:
    """Flatten the seed-suggestion output into a list of {tag, text} objects.

    The *-seed personas ask for one JSON array of 3 {tag, text} objects, but the
    model often emits several single-element arrays on their own lines. A greedy
    [.*] match would span them all and fail to parse, so we parse each bracketed
    array independently and flatten, then normalize to {tag, text} (deriving a tag
    from the text for any bare-string or tag-less element).
    """
    raw: list = []
    for arr in re.findall(r'\[[^\[\]]*\]', result, re.DOTALL):
        try:
            parsed = json.loads(arr)
        except (json.JSONDecodeError, ValueError):
            continue
        if isinstance(parsed, list):
            raw.extend(parsed)
    out: list = []
    for item in raw:
        if isinstance(item, str):
            text = item.strip()
            if text:
                out.append({"tag": _derive_seed_tag(text), "text": text})
        elif isinstance(item, dict):
            text = str(item.get("text") or item.get("suggestion") or item.get("value") or "").strip()
            if not text:
                continue
            tag = str(item.get("tag") or item.get("label") or item.get("name") or "").strip()
            out.append({"tag": tag or _derive_seed_tag(text), "text": text})
    return out


@seed_bp.route('/frame', methods=['POST'])
def seed_frame():
    """N alternative problem framings → [{type, framing}]."""
    data = request.json or {}
    count = int(data.get('count', 3))
    persona = OPERATION_CONFIG['frame']['persona'].format(count=count)
    prompt = f"Rough research idea:\n{_idea_text(data)}\n"
    result = _run_chain(persona, prompt)
    try:
        framings = _parse_array(result)
    except (json.JSONDecodeError, ValueError) as e:
        print(f"[seed/frame] parse failed: {e}")
        framings = []
    return jsonify({"framings": framings})


@seed_bp.route('/decompose', methods=['POST'])
def seed_decompose():
    """Domain map → { domain: [concept, ...] }."""
    data = request.json or {}
    # The decompose persona embeds a {{'...'}}-style example for str.format; we do
    # not format it, so collapse the escaped braces back to literals.
    persona = OPERATION_CONFIG['decompose']['persona'].replace('{{', '{').replace('}}', '}')
    prompt = (
        f"Source text / concept to decompose:\n{_idea_text(data)}\n"
        "Organize the material into 3-4 research domains, each grouping 3-4 closely "
        "related, specific concepts. Output ONLY a strict JSON object mapping domain "
        "name to an array of concept strings."
    )
    result = _run_chain(persona, prompt)
    try:
        domains = _parse_object(result)
    except (json.JSONDecodeError, ValueError) as e:
        print(f"[seed/decompose] parse failed: {e}")
        domains = {}
    return jsonify({"domains": domains})


def _seed_suggestions(op_key: str):
    data = request.json or {}
    persona = OPERATION_CONFIG[op_key]['persona']
    prompt = f"Idea:\n{_idea_text(data)}"
    result = _run_chain(persona, prompt)
    suggestions = _collect_tagged(result)
    if not suggestions:
        print(f"[seed/{op_key}] no suggestions parsed from: {result[:200]!r}")
    return jsonify({"suggestions": suggestions})


@seed_bp.route('/associate', methods=['POST'])
def seed_associate():
    """3 cross-disciplinary starting points → [{tag, text}, ...]."""
    return _seed_suggestions('associate-seed')


@seed_bp.route('/think-outside-the-box', methods=['POST'])
def seed_think_outside_the_box():
    """3 provocative reframings → [{tag, text}, ...]."""
    return _seed_suggestions('think-outside-the-box-seed')
