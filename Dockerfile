# Secentic control plane and gateway. Used by docker-compose.yml (with PostgreSQL); see the user
# guide, "Running with Docker".
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /srv/secentic

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY app ./app
COPY secentic_sdk ./secentic_sdk
COPY examples ./examples
COPY evaluation ./evaluation

# Never run as root; the process needs no write access to its own code.
RUN useradd --system --uid 10001 secentic
USER secentic

EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2)"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
