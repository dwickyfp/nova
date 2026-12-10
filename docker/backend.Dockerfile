FROM python:3.11.13-slim AS builder
ARG UV_VERSION=0.8.17
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir "uv==${UV_VERSION}"
WORKDIR /opt/lakespace/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv UV_HTTP_TIMEOUT=180 uv sync --frozen --no-dev --no-install-project

# The engine's schema migrations, without the rest of the engine sources, for
# the engine bootstrap (docker/lakespace-engine/bootstrap.py) in production.
FROM python:3.11.13-slim AS engine-migrations
COPY engine/crates /src/engine/crates
RUN cd /src && mkdir /out \
    && find engine/crates -path '*/migrations/*.sql' -type f | tar -cf - -T - | tar -xf - -C /out

FROM python:3.11.13-slim
WORKDIR /opt/lakespace/backend
COPY --from=builder /opt/lakespace/backend/.venv /opt/lakespace/backend/.venv
COPY backend/ ./
COPY docs/ /opt/lakespace/docs/
COPY --from=engine-migrations /out/engine /engine
COPY docker/lakespace-engine/bootstrap.py /opt/lakespace-engine/bootstrap.py
COPY docker/backend-entrypoint.sh /usr/local/bin/lakespace-backend-entrypoint
RUN chmod 0555 /usr/local/bin/lakespace-backend-entrypoint
ENV PATH="/opt/lakespace/backend/.venv/bin:${PATH}"
EXPOSE 8000 4406
ENTRYPOINT ["lakespace-backend-entrypoint"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
