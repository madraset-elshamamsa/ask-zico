# Build from the evals folder: docker build -f runner/Dockerfile .
FROM python:3.13-slim
RUN pip install --no-cache-dir uv==0.14.0
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PATH="/app/runner/.venv/bin:$PATH" PYTHONUNBUFFERED=1
WORKDIR /app/runner
COPY runner/pyproject.toml runner/uv.lock ./
RUN uv sync --locked --no-dev
COPY patterns/*.py /app/patterns/
COPY site-pages /app/site-pages
COPY runner/eval_runner eval_runner
RUN useradd runner && mkdir /cache && chown runner /cache
USER runner
