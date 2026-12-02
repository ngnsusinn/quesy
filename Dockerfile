# ==============================================================================
# Multi-stage Dockerfile for Quesy Teacher Studio
# Circular 32/2018/TT-BGDĐT & Decision 764/QĐ-BGDĐT (Format 2025)
# ==============================================================================

FROM node:22-bookworm-slim AS frontend-deps
WORKDIR /app
COPY package.json .
RUN npm install --omit=dev

FROM python:3.13-slim-bookworm AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir --user -r requirements.txt

# Final runtime image
FROM python:3.13-slim-bookworm AS runner

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    fonts-liberation \
    chromium \
    fontconfig \
    tesseract-ocr \
    tesseract-ocr-vie \
    && rm -rf /var/lib/apt/lists/*

# Copy installed packages from builder
COPY --from=builder /root/.local /root/.local
COPY --from=frontend-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=frontend-deps /app/node_modules /app/node_modules
ENV PATH=/root/.local/bin:$PATH
ENV PYTHONPATH=/app
ENV MPLCONFIGDIR=/tmp/quesy-matplotlib
ENV XDG_CONFIG_HOME=/tmp/quesy-config XDG_CACHE_HOME=/tmp/quesy-cache

# Copy application code
COPY backend /app/backend
COPY frontend /app/frontend
COPY scripts /app/scripts
COPY start_server.py /app/start_server.py
COPY storage/latex_packages /app/storage/latex_packages

EXPOSE 8000

CMD ["sh", "-c", "if [ \"${QUESY_SERVERLESS:-${VERCEL:-}}\" = 1 ]; then export PORT=${PORT:-80} FORWARDED_ALLOW_IPS='*'; fi; exec python -m uvicorn backend.main:app --host 0.0.0.0 --port \"${PORT:-8000}\""]
