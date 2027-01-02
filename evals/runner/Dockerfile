# Build from the evals folder: docker build -f runner/Dockerfile --target local .
FROM python:3.13-slim AS base
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy PATH="/app/runner/.venv/bin:$PATH" PYTHONUNBUFFERED=1
WORKDIR /app/runner
RUN pip install --no-cache-dir uv==0.14.0
COPY runner/pyproject.toml runner/uv.lock ./
RUN uv sync --locked --no-dev
COPY patterns/*.py /app/patterns/
COPY site-pages /app/site-pages
COPY runner/eval_runner eval_runner

# For compose.yaml: the API and the worker.
FROM base AS local
RUN useradd runner && mkdir /cache && chown runner /cache
USER runner

FROM base AS aws
RUN uv sync --locked --no-dev --group aws
ENV EVAL_RUNNER_CACHE=/tmp/cache

# The adapter turns Lambda's events into normal HTTP requests.
FROM aws AS aws-api
COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0 /lambda-adapter /opt/extensions/lambda-adapter
ENV PORT=8000 AWS_LWA_READINESS_CHECK_PATH=/health
CMD ["uvicorn", "--factory", "eval_runner.aws:create_app", "--port", "8000"]

FROM aws AS aws-worker
CMD ["python", "-m", "awslambdaric", "eval_runner.aws.work"]
