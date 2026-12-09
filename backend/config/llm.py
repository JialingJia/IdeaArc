"""Builds the chat model used across the backend from settings in backend/.env.

Two kinds of LLM server are supported:

  LLM_PROVIDER=openai   Any OpenAI-compatible server (OpenAI, vLLM, Ollama,
                        LiteLLM, LM Studio, ...). Set LLM_BASE_URL, LLM_API_KEY
                        and LLM_MODEL.
  LLM_PROVIDER=bedrock  Amazon Bedrock (default). Uses the usual AWS
                        credentials plus AWS_DEFAULT_REGION and LLM_MODEL.

Optional: LLM_MAX_TOKENS (default 8192), LLM_TEMPERATURE (unset = model default).
"""
import os

DEFAULT_BEDROCK_MODEL = "us.anthropic.claude-sonnet-4-6"


def make_llm():
    provider = os.environ.get("LLM_PROVIDER", "bedrock").strip().lower()
    model = os.environ.get("LLM_MODEL", "").strip()
    max_tokens = int(os.environ.get("LLM_MAX_TOKENS", "8192"))
    temperature = os.environ.get("LLM_TEMPERATURE", "").strip()

    if provider == "openai":
        from langchain_openai import ChatOpenAI

        if not model:
            raise RuntimeError("LLM_MODEL must be set when LLM_PROVIDER=openai")
        kwargs = {
            "model": model,
            "api_key": os.environ.get("LLM_API_KEY") or "not-needed",
            "max_tokens": max_tokens,
        }
        base_url = os.environ.get("LLM_BASE_URL", "").strip()
        if base_url:
            kwargs["base_url"] = base_url
        if temperature:
            kwargs["temperature"] = float(temperature)
        return ChatOpenAI(**kwargs)

    if provider == "bedrock":
        from langchain_aws import ChatBedrock

        kwargs = {
            "model_id": model or DEFAULT_BEDROCK_MODEL,
            "region_name": os.environ.get("AWS_DEFAULT_REGION", "us-east-2"),
            "beta_use_converse_api": True,
            "max_tokens": max_tokens,
        }
        if temperature:
            kwargs["model_kwargs"] = {"temperature": float(temperature)}
        return ChatBedrock(**kwargs)

    raise RuntimeError(f"Unknown LLM_PROVIDER '{provider}' (use 'openai' or 'bedrock')")
