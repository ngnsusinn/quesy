import hashlib
import hmac
import json
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.config import settings
from backend.database import get_database
from backend.main import app
from backend.routers import composer
from backend.services.ai_billing import token_usage
from backend.services.ai_provider_service import default_ai_provider_service
from backend.services.wallet import MICROS_PER_VND, wallet_entry

WALLET = "/api/v1/wallet"
SECRET = "sepay-test-secret"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(settings, "SEPAY_WEBHOOK_SECRET", SECRET)
    monkeypatch.setattr(settings, "SEPAY_BANK", "Vietcombank")
    monkeypatch.setattr(settings, "SEPAY_ACCOUNT_NUMBER", "0123456789")
    monkeypatch.setattr(settings, "SEPAY_VIRTUAL_ACCOUNT", "")
    with TestClient(app) as test_client:
        yield test_client


def register(client):
    response = client.post("/api/v1/auth/register", json={
        "email": f"wallet-{uuid4().hex}@example.invalid", "password": "test-password", "full_name": "Ví kiểm thử",
    })
    assert response.status_code == 201, response.text
    data = response.json()
    return data["user"]["id"], {"Authorization": "Bearer " + data["access_token"]}


def create_order(client, headers):
    response = client.post(WALLET + "/topups", headers=headers, json={"amount_vnd": 10_000})
    assert response.status_code == 201, response.text
    return response.json()["code"]


def post_webhook(client, order_code, transaction_id, *, secret=SECRET, age=0, **fields):
    payload = {"id": transaction_id, "accountNumber": "0123456789", "transferType": "in",
               "transferAmount": 10_000, "code": None, "content": f"Chuyen khoan {order_code}", **fields}
    raw = json.dumps(payload, indent=2).encode()
    timestamp = str(int(time.time()) - age)
    signature = hmac.new(secret.encode(), timestamp.encode() + b"." + raw, hashlib.sha256).hexdigest()
    return client.post(WALLET + "/sepay/webhook", content=raw, headers={
        "X-SePay-Timestamp": timestamp, "X-SePay-Signature": "sha256=" + signature,
    })


def test_sepay_only_credits_matching_order_once(client):
    assert client.get(WALLET).status_code == 401
    user_id, headers = register(client)
    _, other = register(client)
    code = create_order(client, headers)
    other_code = create_order(client, other)
    transaction_id = uuid4().int % (2**62) + 1
    assert client.get(f"{WALLET}/topups/{code}", headers=other).status_code == 404
    assert client.get(f"/api/v1/admin/accounts/{user_id}/wallet", headers=other).status_code == 403
    assert post_webhook(client, code, transaction_id, secret="wrong").status_code == 401
    assert post_webhook(client, code, transaction_id, age=301).status_code == 401
    assert post_webhook(client, code, transaction_id, transferAmount=9_999).json() == {"success": True}
    assert post_webhook(client, code, transaction_id, accountNumber="9876543210").status_code == 200
    assert post_webhook(client, code, transaction_id, transferType="out").status_code == 200
    assert post_webhook(client, code, 0).status_code == 200
    assert client.get(WALLET, headers=headers).json()["balance_micros"] == 0

    with ThreadPoolExecutor(max_workers=4) as workers:
        deliveries = list(workers.map(lambda _: post_webhook(client, code, transaction_id), range(4)))
    assert all(response.json() == {"success": True} for response in deliveries)
    assert post_webhook(client, other_code, transaction_id).status_code == 200
    assert post_webhook(client, code, transaction_id + 1).status_code == 200
    assert client.get(f"{WALLET}/topups/{code}", headers=headers).json()["status"] == "PAID"
    assert client.get(f"{WALLET}/topups/{other_code}", headers=other).json()["status"] == "PENDING"
    wallet = client.get(WALLET, headers=headers).json()
    assert wallet["balance_micros"] == 10_000 * MICROS_PER_VND
    assert [entry["kind"] for entry in wallet["entries"]] == ["TOPUP"]

    login = client.post("/api/v1/auth/login", json={"email": "admin@quesy.vn", "password": "admin123456"})
    admin_headers = {"Authorization": "Bearer " + login.json()["access_token"]}
    balance = client.get(f"/api/v1/admin/accounts/{user_id}/wallet", headers=admin_headers).json()["balance_micros"]
    assert balance == wallet["balance_micros"]


def test_copilot_charges_provider_usage_and_serializes_calls(client, monkeypatch):
    monkeypatch.setattr(settings, "AI_BILLING_ENABLED", True)
    monkeypatch.setattr(settings, "AI_VND_PER_MILLION", 250_000)
    monkeypatch.setattr(default_ai_provider_service, "api_key", "fake-provider-key")
    monkeypatch.setattr(default_ai_provider_service, "provider", "custom")
    monkeypatch.setattr(default_ai_provider_service, "base_url", "https://provider.invalid/v1")
    user_id, headers = register(client)
    code = create_order(client, headers)
    assert post_webhook(client, code, uuid4().int % (2**62) + 1, code=code, content="").status_code == 200

    started, can_finish = Event(), Event()
    payload = {"choices": [{"message": {"content": "Kết quả kiểm thử từ nhà cung cấp."}}]}

    class Provider:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def post(self, *args, **kwargs):
            started.set()
            assert can_finish.wait(10)
            return httpx.Response(200, json=payload)

    monkeypatch.setattr(composer, "httpx", SimpleNamespace(Client=lambda **_: Provider()))

    def chat():
        return client.post("/api/v1/composer/chat", headers=headers, json={"message": "Giải thích định lý Rolle."})

    can_finish.set()
    assert chat().status_code == 502  # A response without usage cannot be used as paid output.
    assert client.get(WALLET, headers=headers).json()["balance_micros"] == 10_000 * MICROS_PER_VND
    payload["usage"] = {"total_tokens": 48_001}
    can_finish.clear()
    started.clear()
    with ThreadPoolExecutor(max_workers=1) as workers:
        first_call = workers.submit(chat)
        try:
            assert started.wait(10)
            assert chat().status_code == 409
        finally:
            can_finish.set()
        assert first_call.result().status_code == 200
    started.clear()
    assert chat().status_code == 402
    stream = client.post("/api/v1/composer/chat", headers={**headers, "Accept": "application/x-ndjson"},
                         json={"message": "Đọc nội dung ảnh.", "images": ["data:image/png;base64,AA=="]})
    assert stream.status_code == 200
    result = json.loads(stream.text.splitlines()[-1])["result"]
    assert result["image_processing_failed"] and "Số dư ví đã hết" in result["reply"]
    assert not started.is_set()
    wallet = client.get(WALLET, headers=headers).json()
    assert wallet["vnd_per_million_tokens"] == 250_000
    assert wallet["balance_micros"] == -2_000 * MICROS_PER_VND - 250_000
    usage = [entry for entry in wallet["entries"] if entry["kind"] == "AI_USAGE"]
    assert len(usage) == 1
    assert usage[0]["amount_micros"] == -12_000 * MICROS_PER_VND - 250_000
    assert usage[0]["details"]["total_tokens"] == 48_001
    stored = get_database().wallet_entries.find_one({"user_id": user_id, "kind": "AI_USAGE"})
    assert stored["details"]["vnd_per_million_tokens"] == 250_000


def test_wallet_shows_legacy_token_totals_and_original_amount(client):
    user_id, headers = register(client)
    entry = wallet_entry(f"ai:{uuid4()}", user_id, -1_755_000, "AI_USAGE", {
        "model": "gemini-3.8-flash", "input_tokens": 120, "output_tokens": 37,
        "input_vnd_per_million": 10_000, "output_vnd_per_million": 15_000,
    })
    get_database().wallet_entries.insert_one(entry)
    row, = client.get(WALLET, headers=headers).json()["entries"]
    assert row["details"] == {"model": "gemini-3.8-flash", "total_tokens": 157}
    assert row["amount_micros"] == -1_755_000


def test_virtual_account_must_match_the_order(client, monkeypatch):
    monkeypatch.setattr(settings, "SEPAY_VIRTUAL_ACCOUNT", "VA12345678")
    _, headers = register(client)
    code = create_order(client, headers)
    order = client.get(f"{WALLET}/topups/{code}", headers=headers).json()
    assert order["account_number"] == "VA12345678"
    assert "acc=VA12345678" in order["qr_url"]
    transaction_id = uuid4().int % (2**62) + 1
    assert post_webhook(client, code, transaction_id).status_code == 200
    assert client.get(WALLET, headers=headers).json()["balance_micros"] == 0
    assert post_webhook(client, code, transaction_id, subAccount="VA12345678").status_code == 200
    assert client.get(WALLET, headers=headers).json()["balance_micros"] == 10_000 * MICROS_PER_VND


def test_provider_token_usage_includes_thinking_and_cached_tokens():
    assert token_usage({"usageMetadata": {"promptTokenCount": 10, "toolUsePromptTokenCount": 2,
                                         "thoughtsTokenCount": 3, "totalTokenCount": 30}}, "gemini") == 30
    assert token_usage({"usageMetadata": {"totalTokenCount": 30}}, "openai") == 30
    assert token_usage({"usage": {"input_tokens": 3, "output_tokens": 4, "cache_read_input_tokens": 6,
                                  "cache_creation_input_tokens": 5}}, "anthropic") == 18
    assert token_usage({"usage": {"prompt_tokens": 14, "completion_tokens": 4}}, "openai") == 18
    assert token_usage({"usage": {"prompt_tokens": 3, "completion_tokens": 15}}, "openai") == 18
