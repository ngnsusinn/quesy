from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session
from backend.config import SERVERLESS, settings
from backend.database import get_db
from backend.models import AccountRevision, User
from backend.services.auth_service import (
    hash_password,
    verify_password,
    create_access_token,
    get_current_active_user,
    get_session_token,
    is_same_origin_request,
    revoke_access_token,
    ACCESS_TOKEN_EXPIRE_DAYS,
    DEMO_EMAILS,
    SESSION_COOKIE,
)

router = APIRouter(prefix="/api/v1/auth", tags=["Auth"])

class RegisterRequest(BaseModel):
    email: str
    password: str = Field(..., min_length=6)
    full_name: str
    role: Optional[Literal["TEACHER", "STUDENT"]] = "TEACHER"

class LoginRequest(BaseModel):
    email: str
    password: str

class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: dict


def public_user(user: User) -> dict:
    return {
        "id": user.id,
        "email": user.email,
        "full_name": user.full_name,
        "role": user.role,
        "avatar_url": user.avatar_url,
        "oauth_provider": user.oauth_provider,
    }


def issue_session(user: User, request: Request, response: Response, db: Session) -> dict:
    revision = db.get(AccountRevision, user.id)
    token = create_access_token({
        "sub": user.id, "email": user.email, "role": user.role,
        "revision": revision.revision if revision else 0,
    })
    if is_same_origin_request(request):
        response.set_cookie(
            SESSION_COOKIE, token, max_age=ACCESS_TOKEN_EXPIRE_DAYS * 86400,
            httponly=True, samesite="lax", secure=request.url.scheme == "https",
        )
    return {"access_token": token, "user": public_user(user)}


@router.post("/register", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
def register(payload: RegisterRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    email = payload.email.strip().lower()
    if email in DEMO_EMAILS:
        raise HTTPException(status_code=400, detail="Email is reserved")
    existing = db.query(User).filter(func.lower(User.email) == email).first()
    if existing:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Email already registered")
    
    user = User(
        email=email,
        hashed_password=hash_password(payload.password),
        full_name=payload.full_name,
        role=payload.role or "TEACHER",
        oauth_provider="local"
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    return issue_session(user, request, response, db)

@router.post("/login", response_model=TokenResponse)
def login(payload: LoginRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    email = payload.email.strip().lower()
    if email in DEMO_EMAILS and not settings.ENABLE_DEMO_ACCOUNTS:
        raise HTTPException(status_code=401, detail="Invalid email or password")
    user = db.query(User).filter(func.lower(User.email) == email).first()
    if not user or not user.hashed_password or not verify_password(payload.password, user.hashed_password):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid email or password")
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="User account is inactive")

    return issue_session(user, request, response, db)

@router.get("/me")
def get_me(current_user: User = Depends(get_current_active_user)):
    return public_user(current_user)

@router.get("/config")
def auth_config():
    config = {"demo_accounts": settings.ENABLE_DEMO_ACCOUNTS}
    if SERVERLESS:
        config["direct_uploads"] = True
    return config


@router.post("/logout")
def logout(
    response: Response,
    token: Optional[str] = Depends(get_session_token),
    db: Session = Depends(get_db),
):
    if token:
        revoke_access_token(token, db)
    response.delete_cookie(SESSION_COOKIE, httponly=True, samesite="lax")
    return {"success": True, "message": "Logged out successfully"}
