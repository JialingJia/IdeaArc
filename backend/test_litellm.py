import os
import requests
from dotenv import load_dotenv

load_dotenv()

LITELLM_API_KEY = os.environ.get("LITELLM_API_KEY")

if not LITELLM_API_KEY:
    print("Error: LITELLM_API_KEY not found in .env")
    exit(1)

# Endpoint from user request
BASE_URL = "https://ai.tejas.tacc.utexas.edu"

print(f"Testing LiteLLM endpoint: {BASE_URL}")

try:
    # Try the standard OpenAI /v1/models endpoint
    response = requests.get(
        f"{BASE_URL}/v1/models",
        headers={"Authorization": f"Bearer {LITELLM_API_KEY}"}
    )
    
    if response.status_code == 200:
        models = response.json().get("data", [])
        print(f"\nSuccess! Found {len(models)} models available:")
        
        # Filter to show Gemini models if present, or all if few
        gemini_models = [m['id'] for m in models if 'gemini' in m['id'].lower()]
        
        if gemini_models:
            print("\nGemini Models:")
            for m in gemini_models:
                print(f" - {m}")
        else:
            print("\nNo Gemini models explicitly found by name. All available models:")
            for m in models:
                print(f" - {m.get('id')}")
    else:
        print(f"Failed to fetch models. Status Code: {response.status_code}")
        print(response.text)
except Exception as e:
    print(f"Error querying endpoint: {e}")
