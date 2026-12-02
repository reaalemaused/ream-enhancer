FROM python:3.12-slim

# FFmpeg does the video work (minterpolate, tmix, cas, libx264, libx265)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server ./server
COPY web ./web

ENV REAM_DATA=/data PORT=8000
# Hugging Face runs the container as a non-root user, so the data folder must be writable
RUN mkdir -p /data && chmod 777 /data
EXPOSE 8000

# One worker process: the job queue lives in memory. FFmpeg itself uses every core.
CMD ["sh", "-c", "uvicorn server.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'"]
