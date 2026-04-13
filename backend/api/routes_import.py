from flask import Blueprint, jsonify, request
import requests
from bs4 import BeautifulSoup
import json
from services.import_service import import_chatgpt_trajectory
from knowledge_graph import get_user_graph, DEFAULT_UID

import_bp = Blueprint('import_bp', __name__)

@import_bp.route('/chatgpt', methods=['POST'])
def import_chatgpt():
    data = request.json
    url = data.get("url", "")
    
    if "chatgpt.com/share/" not in url:
        return jsonify({"error": "Invalid ChatGPT shared link URL."}), 400
        
    try:
        # Full headers to bypass minimal shell/challenge
        headers = {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            "Accept-Language": "en-US,en;q=0.9",
            "Cache-Control": "max-age=0",
            "Sec-Ch-Ua": '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
            "Sec-Ch-Ua-Mobile": "?0",
            "Sec-Ch-Ua-Platform": '"macOS"',
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
            "Upgrade-Insecure-Requests": "1"
        }
        res = requests.get(url, headers=headers, timeout=15)
        if res.status_code != 200:
            return jsonify({"error": f"Failed to fetch URL. Status code: {res.status_code}"}), 400
            
        from services.import_service import extract_transcript_from_html
        
        transcript = extract_transcript_from_html(res.text)
        
        # Fallback for legacy __NEXT_DATA__
        if not transcript.strip():
            soup = BeautifulSoup(res.text, "html.parser")
            next_data = soup.find("script", id="__NEXT_DATA__")
            if next_data:
                try:
                    page_data = json.loads(next_data.string)
                    server_response = page_data["props"]["pageProps"]["serverResponse"]
                    convo_data = server_response["data"]
                    mapping = convo_data.get("mapping", {})
                    
                    messages = []
                    for node_id, node in mapping.items():
                        msg = node.get("message")
                        if msg and msg.get("author", {}).get("role") != "system":
                            role = msg["author"]["role"]
                            content_parts = msg.get("content", {}).get("parts", [""])
                            content = content_parts[0] if content_parts else ""
                            if isinstance(content, str) and content.strip():
                                create_time = msg.get("create_time", 0) or 0
                                messages.append((create_time, role.upper(), content))
                    messages.sort(key=lambda x: x[0])
                    transcript = "\n\n".join([f"[{role}]: {content}" for _, role, content in messages])
                except:
                    pass

        if not transcript.strip():
            return jsonify({"error": "Could not find conversation data in the page HTML. ChatGPT may have changed their layout."}), 400
            
        # Pass to LLM extractor
        from flask import g
        uid = getattr(g, 'uid', DEFAULT_UID)
        graph = get_user_graph(uid)
        result_payload = import_chatgpt_trajectory(graph, transcript)
        
        return jsonify(result_payload), 200
            
    except Exception as e:
        print(f"Error importing ChatGPT link: {e}")
        return jsonify({"error": str(e)}), 500
