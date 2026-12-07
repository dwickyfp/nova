FROM ghcr.io/astral-sh/uv:0.8.17@sha256:e4644cb5bd56fdc2c5ea3ee0525d9d21eed1603bccd6a21f887a938be7e85be1 AS uv
FROM python:3.11.13-bookworm@sha256:4d88a40c18f95eacef39350c1162fa0b7846a8dd1c55311e1e5a60825b7cd6e6

# The full Python image includes the libevent/OpenSSL headers and compiler.
# Keep pooler build and tests together so their shared-library ABI is identical.
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /lakespace/backend
COPY backend/pyproject.toml backend/uv.lock backend/README.md backend/.python-version ./
RUN uv sync --locked --no-dev --group test --no-install-project --python /usr/local/bin/python
COPY backend/tests/integration/build_metadata_pooler.py /tmp/build_metadata_pooler.py
RUN python /tmp/build_metadata_pooler.py /opt/lakespace-pgbouncer \
    && chmod 755 /opt/lakespace-pgbouncer \
    && /opt/lakespace-pgbouncer/pgbouncer --version
COPY backend/app ./app
COPY backend/tests ./tests
COPY backend/metadata_migrations ./metadata_migrations
COPY backend/metadata_import ./metadata_import
COPY docs/sql_docs/ /lakespace/docs/sql_docs/
COPY docs/architecture/production-refactor/inventory.json /lakespace/docs/architecture/production-refactor/inventory.json
ENV PATH="/lakespace/backend/.venv/bin:${PATH}" \
    HOME=/tmp \
    PYTHONDONTWRITEBYTECODE=1 \
    LAKESPACE_TEST_PGBOUNCER_BINARY=/opt/lakespace-pgbouncer/pgbouncer
USER 1000:1000
ENTRYPOINT ["python"]
