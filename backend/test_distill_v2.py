import requests
import json

URL = "http://localhost:5001/api/agent"

payload = {
    "operation": "distill",
    "selectedText": "Artificial Intelligence in healthcare can improve diagnostic accuracy but faces challenges in data privacy.",
    "userInput": {
        "nodeId": "welcome",
        "userReflections": "Healthcare AI",
        "subOperation": "initial"
    }
}

print("Testing Distill Initial Pass...")
try:
    response = requests.post(URL, json=payload)
    print(f"Status: {response.status_code}")
    data = response.json()
    print("Output Structure:")
    print(json.dumps(data.get("payload", {}).get("output"), indent=2))
    print("\nReferences Count (approx):", len(data.get("payload", {}).get("refs", "").split("---")))
except Exception as e:
    print(f"Error: {e}")

payload_more = {
    "operation": "distill",
    "selectedText": "Artificial Intelligence in healthcare can improve diagnostic accuracy but faces challenges in data privacy.",
    "userInput": {
        "nodeId": "welcome",
        "subOperation": "more_concepts",
        "domain": "Data Privacy"
    }
}

print("\nTesting Distill More Concepts...")
try:
    response = requests.post(URL, json=payload_more)
    print(f"Status: {response.status_code}")
    data = response.json()
    print("Output for Data Privacy:")
    print(json.dumps(data.get("payload", {}).get("output"), indent=2))
except Exception as e:
    print(f"Error: {e}")
