import uuid
from fastapi.testclient import TestClient
from backend.main import app
from factories import authenticated_client

def test_auth_register_and_login():
    client = TestClient(app)
    unique_email = f"testteacher_{uuid.uuid4().hex[:6]}@quesy.vn"
    reg_res = client.post("/api/v1/auth/register", json={
        "email": unique_email,
        "password": "password123",
        "full_name": "Test Teacher",
        "role": "TEACHER"
    })
    assert reg_res.status_code == 201
    data = reg_res.json()
    assert "access_token" in data
    assert data["user"]["email"] == unique_email
    token = data["access_token"]

    login_res = client.post("/api/v1/auth/login", json={
        "email": unique_email,
        "password": "password123"
    })
    assert login_res.status_code == 200
    login_data = login_res.json()
    assert "access_token" in login_data

    me_res = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me_res.status_code == 200
    me_data = me_res.json()
    assert me_data["email"] == unique_email

def test_question_bank_count_and_filters():
    client = authenticated_client(app)
    res = client.get("/api/v1/questions/count")
    assert res.status_code == 200
    counts = res.json()
    assert "total" in counts
    assert "single_choice" in counts

    list_res = client.get("/api/v1/questions?limit=5")
    assert list_res.status_code == 200
    assert isinstance(list_res.json(), list)

def test_composer_save_to_bank():
    client = authenticated_client(app)
    tree = client.get("/api/v1/taxonomy/tree").json()
    scope = {"subject_id": tree["subject_id"], "grade_id": tree["grade_id"]}
    inventory_url = "/api/v1/matrices/bank-inventory"
    before = client.get(inventory_url, params=scope).json()["inventory"]
    latex_sample = r"""
    \begin{ex}
    Cho hàm số $y = x^3 - 3x$. Giá trị cực tiểu của hàm số là:
    \choice
    {\True $-2$}
    {$2$}
    {$0$}
    {$-1$}
    \begin{loigiai}
    Đạo hàm $y' = 3x^2 - 3$, cho $y' = 0 \Rightarrow x = \pm 1$. Giá trị cực tiểu là $y(1) = -2$.
    \end{loigiai}
    \end{ex}
    """
    res = client.post("/api/v1/composer/save-to-bank", json={"latex_code": latex_sample})
    assert res.status_code == 200
    data = res.json()
    assert data["success"] is True
    assert data["total_saved"] >= 1
    assert "counts" in data
    assert data["unclassified_count"] == 0
    saved, *_ = client.get("/api/v1/questions", params={"keyword": "Giá trị cực tiểu của hàm số là:"}).json()
    assert saved["learning_outcome_code"] == "TOAN12.GT.01"
    assert {key: saved[key] for key in scope} == scope
    archetype = saved["problem_archetype_id"]
    assert archetype
    level = saved["cognitive_level"]
    after = client.get(inventory_url, params=scope).json()["inventory"]
    assert after[archetype]["SINGLE_CHOICE"][level] == before.get(archetype, {}).get("SINGLE_CHOICE", {}).get(level, 0) + 1


def test_retag_legacy_question_for_matrix():
    client = authenticated_client(app)
    created = client.post("/api/v1/questions", json={
        "stem": "Tính xác suất theo công thức Bayes.", "item_format": "SHORT_ANSWER",
        "short_answer_key": "0.5", "cognitive_level": "APPLICATION",
    }).json()
    assert created["learning_outcome_code"] is None
    updated = client.put(f"/api/v1/questions/{created['id']}", json={"learning_outcome_id": "TOAN12.TK.02"})
    assert updated.status_code == 200, updated.text
    saved = updated.json()
    assert saved["learning_outcome_code"] == "TOAN12.TK.02"
    assert saved["short_answer_key"] == "0.5"
    inventory = client.get("/api/v1/matrices/bank-inventory", params={
        "subject_id": "TOAN", "grade_id": "GRADE_12",
    }).json()["inventory"]
    assert inventory[saved["problem_archetype_id"]]["SHORT_ANSWER"]["APPLICATION"] >= 1
