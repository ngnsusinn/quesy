import mimetypes
from urllib.parse import quote, urlsplit

from backend.config import settings
from backend.services.ai_billing import request_ai


PROVIDER_BASE_URLS = {
    "gemini": "https://generativelanguage.googleapis.com/v1beta",
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "custom": "",
}


class AIProviderError(RuntimeError):
    def __init__(self, status_code: int):
        super().__init__(f"Nhà cung cấp AI trả về HTTP {status_code}.")
        self.status_code = status_code


def _base_url(service):
    base = (service.base_url or PROVIDER_BASE_URLS[service.provider]).rstrip("/")
    if service.provider == "gemini":
        # Settings from older versions used Google's OpenAI compatibility URL for Copilot.
        return base.removesuffix("/openai")
    if base and not urlsplit(base).path:
        return base + "/v1"
    return base


def ai_is_configured(service):
    if not service or service.provider not in PROVIDER_BASE_URLS or not service.api_key or not service.model:
        return False
    try:
        url = urlsplit(_base_url(service))
    except ValueError:
        return False
    return bool(url.scheme in {"http", "https"} and url.hostname and not (url.username or url.query or url.fragment))


def _native_part(part, provider):
    if part["type"] == "text":
        if provider == "gemini":
            return {"text": part["text"]}
        return part

    is_file = part["type"] == "file"
    uri = part["file"]["file_data"] if is_file else part["image_url"]["url"]
    if uri.startswith("data:"):
        metadata, _, data = uri[5:].partition(",")
        mime, _, encoding = metadata.partition(";")
        if not mime or encoding != "base64" or not data:
            raise AIProviderError(422)
        if provider == "gemini":
            return {"inlineData": {"mimeType": mime, "data": data}}
        source = {"type": "base64", "media_type": mime, "data": data}
    elif provider == "gemini":
        mime = mimetypes.guess_type(urlsplit(uri).path)[0] or "image/jpeg"
        return {"fileData": {"mimeType": mime, "fileUri": uri}}
    else:
        source = {"type": "url", "url": uri}
    return {"type": "document" if is_file else "image", "source": source}


def _native_messages(messages, provider):
    system = "\n\n".join(message["content"] for message in messages if message["role"] == "system")
    turns = []
    for message in messages:
        role = message["role"]
        if role == "system":
            continue
        content = message["content"]
        parts = [{"type": "text", "text": content}] if isinstance(content, str) else content
        parts = [_native_part(part, provider) for part in parts]
        if provider == "gemini":
            turns.append({"role": "model" if role == "assistant" else "user", "parts": parts})
        else:
            turns.append({"role": role, "content": parts})
    return system, turns


def generate_reply(client, service, messages, *, json_output=False, **request_options):
    """Send one completion through the configured provider and meter its reported usage."""
    if not ai_is_configured(service):
        raise ValueError("Chưa cấu hình API Key, nhà cung cấp hoặc model AI trong .env.")
    provider = service.provider
    base = _base_url(service)
    model = service.model
    temperature = settings.AI_TEMPERATURE
    max_tokens = settings.AI_MAX_TOKENS
    usage_format = "openai"

    if provider == "gemini":
        system, turns = _native_messages(messages, provider)
        model_path = quote(model.removeprefix("models/"), safe="")
        endpoint = f"{base}/models/{model_path}:generateContent"
        headers = {"x-goog-api-key": service.api_key}
        generation = {"temperature": temperature, "maxOutputTokens": max_tokens}
        if json_output:
            generation["responseMimeType"] = "application/json"
        payload = {"contents": turns, "systemInstruction": {"parts": [{"text": system}]}, "generationConfig": generation}
        usage_format = "gemini"
    elif provider == "anthropic":
        system, turns = _native_messages(messages, provider)
        endpoint = f"{base}/messages"
        headers = {"x-api-key": service.api_key, "anthropic-version": "2023-06-01"}
        payload = {"model": model, "system": system, "messages": turns, "temperature": temperature, "max_tokens": max_tokens}
        usage_format = "anthropic"
    else:
        endpoint = f"{base}/chat/completions"
        headers = {"Authorization": f"Bearer {service.api_key}"}
        payload = {"model": model, "messages": messages, "temperature": temperature, "max_tokens": max_tokens}
        if json_output and ("gpt" in model.lower() or "json" in model.lower()):
            payload["response_format"] = {"type": "json_object"}

    response, data = request_ai(client, endpoint, payload=payload, headers=headers, provider=provider,
                                model=model, usage_format=usage_format, **request_options)
    if response.status_code != 200:
        raise AIProviderError(response.status_code)
    if provider == "gemini" or (not data.get("choices") and data.get("candidates")):
        candidate = (data.get("candidates") or [{}])[0]
        parts = candidate.get("content", {}).get("parts", [])
        return "".join(part.get("text", "") for part in parts if not part.get("thought")), candidate.get("finishReason") or ""
    if provider == "anthropic":
        return "".join(part["text"] for part in data.get("content", []) if part["type"] == "text"), data.get("stop_reason") or ""
    choice = (data.get("choices") or [{}])[0]
    return choice.get("message", {}).get("content") or "", choice.get("finish_reason") or ""
