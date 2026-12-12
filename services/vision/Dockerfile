FROM python:3.11-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libgl1 \
    libegl1 \
    libgles2 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .
ENV VISION_PORT=8001
EXPOSE 8001
CMD ["sh", "-c", "exec uvicorn api:app --host 0.0.0.0 --port ${VISION_PORT:-8001}"]
