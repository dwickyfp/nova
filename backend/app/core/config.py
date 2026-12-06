"""Type-safe configuration from environment variables."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse
from uuid import UUID

import yaml
from pydantic import Field, SecretStr
from pydantic_settings import (
    BaseSettings,
    DotEnvSettingsSource,
    PydanticBaseSettingsSource,
    SettingsConfigDict,
)

from app.core.renamed_settings import refuse_renamed_settings


class MetadataMigratorSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="LAKESPACE_METADATA_MIGRATOR_", hide_input_in_errors=True,
    )

    dsn: SecretStr
    statement_timeout_ms: int = Field(default=60000, gt=0, le=600000)
    lock_timeout_ms: int = Field(default=5000, gt=0, le=60000)


class MetadataBootstrapSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="LAKESPACE_METADATA_BOOTSTRAP_", hide_input_in_errors=True,
    )

    dsn: SecretStr
    deployment_id: UUID
    role_passwords: SecretStr
    statement_timeout_ms: int = Field(default=60000, gt=0, le=600000)
    lock_timeout_ms: int = Field(default=5000, gt=0, le=60000)


class MetadataRuntimeSettings(BaseSettings):
    """Where application processes reach `nova_control` and which epoch they serve.

    Every process connects with its own workload login (`app.core.metadata_process`).
    Passwords come from exactly one of `LAKESPACE_METADATA_PASSWORDS` (a JSON object
    from login name to password) or `LAKESPACE_METADATA_PASSWORDS_FILE` (the same
    JSON in a private file). Owner, migrator, backup and readonly logins are
    never accepted here.
    """

    model_config = SettingsConfigDict(
        env_prefix="LAKESPACE_METADATA_", env_file=".env", env_file_encoding="utf-8",
        extra="ignore", hide_input_in_errors=True,
    )

    host: str = Field(min_length=1, max_length=253)
    #: Optional IP address to dial while `host` remains the verified TLS name.
    hostaddr: str = Field(default="", max_length=64)
    port: int = Field(default=5432, ge=1, le=65535)
    sslrootcert: Path
    passwords: SecretStr | None = None
    passwords_file: Path | None = None
    #: The schema revision and epoch this deployment was released against.
    schema_version: int = Field(gt=0)
    epoch: UUID
    pool_max_size: int = Field(default=10, ge=1, le=200)
    pool_max_waiting: int = Field(default=40, ge=1, le=10000)
    acquire_timeout_seconds: float = Field(default=5.0, gt=0, le=60)
    statement_timeout_ms: int = Field(default=15000, gt=0, le=600000)
    lock_timeout_ms: int = Field(default=3000, gt=0, le=60000)
    idle_transaction_timeout_ms: int = Field(default=30000, gt=0, le=600000)
    #: How long a starting process waits for PostgreSQL to become reachable.
    startup_deadline_seconds: float = Field(default=180.0, gt=0, le=3600)
    #: How often worker roles re-check metadata readiness.
    readiness_interval_seconds: float = Field(default=15.0, gt=0, le=600)


class Settings(BaseSettings):
    """LakeSpace backend configuration. All values from env vars or .env file."""

    # --- StarRocks ---
    STARROCKS_HOST: str = "localhost"
    STARROCKS_FE_MYSQL_PORT: int = 9030
    STARROCKS_HTTP_PORT: int = 8030
    STARROCKS_ROOT_USER: str = "root"
    STARROCKS_ROOT_PASSWORD: str = ""

    #: The session timezone LakeSpace pins on every StarRocks connection, so ``NOW()``
    #: and naive DATETIME round-trips agree regardless of the engine's global.
    #: ``init-nova.sql`` sets the matching global. Empty or whitespace falls back
    #: to ``Asia/Jakarta`` (``database.DEFAULT_TIMEZONE``).
    LAKESPACE_TIMEZONE: str = "Asia/Jakarta"

    # --- Process role ---
    #: Which share of the API service this process runs. ``all`` is the single
    #: process deployment: every route, the schema bootstrap, the background
    #: loops and the embedded MySQL proxy. A split deployment runs one ``web``
    #: process (application API, schema bootstrap, singleton background loops)
    #: and any number of ``query`` processes (SQL and ML execution) behind a
    #: gateway that routes by path, with ``python -m app.proxy`` serving MySQL.
    #: Every role mounts every route; the gateway decides where a request lands.
    LAKESPACE_PROCESS_ROLE: Literal["all", "web", "query"] = "all"

    # --- MySQL protocol proxy ---
    # Values mirror the ``proxy:`` block in docker/lakespace.yaml; the defaults here
    # are what the embedded lifespan uses when nothing overrides them.
    PROXY_ENABLED: bool = True
    PROXY_HOST: str = "0.0.0.0"
    PROXY_PORT: int = 4406
    PROXY_MAX_CONNECTIONS: int = 100
    PROXY_CONNECT_TIMEOUT: int = 10
    PROXY_READ_TIMEOUT: int = 300
    #: Optional cap on the rows the proxy returns for one statement; 0 means no
    #: cap, as on a MySQL server. Results are streamed, so memory does not grow
    #: with the result. A capped result is refused with an explicit error
    #: instead of being truncated: a client cannot tell a silently shortened
    #: result from a complete one.
    PROXY_MAX_ROWS: int = Field(default=0, ge=0)
    #: Host clients should use to reach the proxy. Empty means "infer from the
    #: request" (the browser host), which is correct for the common single-host
    #: deployment. Set it when the proxy is reached through a different
    #: hostname/load balancer than the web UI.
    PROXY_PUBLIC_HOST: str = ""
    #: The proxy's TLS certificate chain and private key (PEM files). Required
    #: when ``LAKESPACE_ENGINE`` is ``nova``: clients then sign in with
    #: ``caching_sha2_password`` over TLS only, and the proxy does not start
    #: without them. Unused on StarRocks.
    PROXY_TLS_CERT_FILE: str = ""
    PROXY_TLS_KEY_FILE: str = ""
    #: The CA certificate (PEM file) notebook and task sandboxes verify the
    #: proxy against on the gateway engine. Empty: the proxy's own certificate,
    #: which is then self-signed and must be marked as a CA (basicConstraints
    #: CA:TRUE). The process that starts sandboxes reads it.
    PROXY_TLS_CA_FILE: str = ""

    # --- SQL execution load ---
    #: Statements at least this long are parsed on a worker thread so one large
    #: script cannot hold the event loop for the whole parse. Shorter ones parse
    #: inline, where the thread hand-off would cost more than the parse. 0 keeps
    #: every parse inline.
    SQL_PARSE_OFFLOAD_MIN_CHARS: int = Field(default=8192, ge=0)
    SQL_PARSE_THREADS: int = Field(default=2, ge=1)
    #: Statements this process runs at once across the query API, the ML
    #: execution routes and the MySQL proxy; 0 means no cap. Work over the cap
    #: is refused (429, or a MySQL error) instead of queueing behind work the
    #: engine has not finished.
    QUERY_MAX_CONCURRENCY: int = Field(default=64, ge=0)
    REPORT_EXPORT_MAX_CONCURRENCY: int = Field(default=2, ge=1)

    #: Audit rows written by one INSERT when several arrive together. Each
    #: caller still waits for its own row to be recorded. 1 writes every row
    #: on its own.
    AUDIT_GROUP_MAX_ROWS: int = Field(default=200, ge=1)

    # --- AI_* SQL functions ---
    #: Where the engine's backends reach this service. ``AI_*`` function bodies
    #: call ``<url>/api/v1/internal/llm/chat/completions`` so the provider key
    #: stays in LakeSpace. Must be reachable from every StarRocks BE, and should be
    #: an internal address: the route is not meant for the public gateway.
    LLM_GATEWAY_URL: str = "http://host.docker.internal:8000"
    LLM_GATEWAY_TIMEOUT_SECONDS: float = 60.0
    #: Where an AI provider endpoint on ``localhost`` is reached. Empty when the
    #: backend runs on the host; a container sets ``host.docker.internal`` so a
    #: model served on the host machine is reachable at ``http://localhost:…``.
    AI_PROVIDER_LOOPBACK_HOST: str = ""
    #: Provider requests this process forwards at once; the rest wait.
    LLM_GATEWAY_MAX_CONCURRENCY: int = Field(default=32, ge=1)
    LLM_USAGE_FLUSH_SECONDS: float = 30.0

    # --- Redis (session store) ---
    REDIS_URL: str = "redis://localhost:6379/0"

    QUERY_AUTOPILOT_LOCAL_LOG_FIXTURES: dict[str, list[Path]] = {}

    # --- Task orchestration: scheduler process (lakespace-scheduler) ---
    # The scheduler is a standalone process (`python -m app.scheduler`); the
    # web process never runs it. All values live here so both processes read
    # the same source of truth.
    SCHEDULER_POLL_INTERVAL_SECONDS: float = 15.0
    SCHEDULER_LEADER_LOCK_KEY: str = "lakespace:scheduler:leader"
    SCHEDULER_LEADER_LOCK_TTL_SECONDS: int = 60
    # The StarRocks session timezone of the scheduler's system connection. LakeSpace
    # writes ``NOW()`` values (e.g. ``created_at``) in this zone and reads them
    # back naive. Empty means "ask the engine" via ``SELECT @@time_zone``, which
    # is the only answer that cannot drift from the deployment. Set it only to
    # override (tests, unusual setups); never hardcode UTC.
    SCHEDULER_ENGINE_TIMEZONE: str = ""

    # --- Task orchestration: Redis Streams transport (lakespace-scheduler → workers) ---
    # Redis is ephemeral transport only; NOVA_SYSTEM is the source of truth.
    TASK_STREAM_KEY: str = "lakespace:tasks:graph_runs"
    TASK_STREAM_GROUP: str = "nova-workers"
    TASK_STREAM_MAXLEN: int = 10000

    # --- Task orchestration: worker process (lakespace-worker) ---
    # The worker consumes graph runs and executes nodes as their owner. The
    # reconciler re-derives work the stream lost (Redis flush, worker death);
    # a RUNNING row whose heartbeat is older than the abandon window is treated
    # as abandoned and re-evaluated, never trusted (design §2, rule 3).
    WORKER_NAME: str = "lakespace-worker"
    WORKER_TASK_POLL_INTERVAL_SECONDS: float = 1.0
    #: A node waits this long for its native TaskRun before being failed. The
    #: engine's own `task_runs_timeout_second` (4 h) is the hard ceiling.
    WORKER_TASK_POLL_TIMEOUT_SECONDS: float = 14400.0
    #: How long a RUNNING node may go without a heartbeat before the reconciler
    #: abandons and re-evaluates it.
    WORKER_HEARTBEAT_TIMEOUT_SECONDS: int = 120
    WORKER_RECONCILE_INTERVAL_SECONDS: float = 30.0
    #: Process-level heartbeat used by the Cluster Monitor. This is separate
    #: from task-run heartbeats: an idle worker must still be observable.
    WORKER_REGISTRY_KEY: str = "lakespace:workers:heartbeats"
    WORKER_PROCESS_HEARTBEAT_INTERVAL_SECONDS: float = 10.0
    WORKER_PROCESS_STALE_SECONDS: int = 30
    #: How many graph runs a worker reads from the stream per drain.
    WORKER_STREAM_BATCH_SIZE: int = 10
    WORKER_MAX_CONCURRENT_GRAPH_RUNS: int = 4
    WORKER_MAX_PARALLEL_NODES: int = 4
    WORKER_SHUTDOWN_GRACE_SECONDS: float = 30.0
    # Dedicated StarRocks principal used only by the standalone task worker.
    # Grant IMPERSONATE on specific task owners; never grant on ALL USERS.
    WORKER_IMPERSONATION_USER: str = ""
    WORKER_IMPERSONATION_PASSWORD: str = ""
    WORKER_IMPERSONATION_ROLE: str = ""
    #: LakeSpace's default for the engine's ``max_task_consecutive_fail_count`` (10).
    #: The reconciler prefers the engine's live value from
    #: ``ADMIN SHOW FRONTEND CONFIG`` and falls back to this when the engine's
    #: FE-config surface is unavailable.
    WORKER_MAX_CONSECUTIVE_FAIL_COUNT: int = 10

    # --- Migration connector (Phase 11) ---
    # Path to the operator-provided ``starrocks-cluster-sync`` binary. LakeSpace
    # never bundles or redistributes it (its license is undeclared), so the
    # operator installs it and points this at the executable. Empty means "not
    # configured"; the connector reports a typed, non-fatal error rather than
    # guessing a location.
    MIGRATION_CLUSTER_SYNC_BINARY: str = ""

    # Whether the execute endpoint also requires the caller to pass the exact
    # target database name as a second confirmation (guards a mis-typed run).
    MIGRATION_EXECUTE_REQUIRE_CONFIRMATION: bool = True

    # Whether execute runs the privilege/storage preflight first and refuses on a
    # missing privilege. On by default: a migration that half-applies because the
    # caller lacked CREATE TABLE is worse than a refusal with the missing grant.
    MIGRATION_EXECUTE_PREFLIGHT: bool = True

    # --- Security ---
    # No default on purpose (NOVA-108): the environment must supply real keys,
    # and startup fails loudly if it does not. A shipped default would be a
    # published signing key; a generated one would change per process.
    SECRET_KEY: str = ""
    FERNET_KEY: str = ""
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60
    SESSION_TTL_SECONDS: int = 3600
    # A reader's News access proof is reused for this long; 0 proves on every read.
    NEWS_PROOF_CACHE_SECONDS: int = 300
    # Older than this, a proof is still used but refreshed in the background.
    NEWS_PROOF_REFRESH_SECONDS: int = 60
    NEWS_PROOF_REFRESH_INTERVAL_SECONDS: int = 30
    # A session that has not read News for this long is no longer kept warm.
    NEWS_PROOF_READER_IDLE_SECONDS: int = 900
    # LakeSpace Catalog: how often the control plane syncs engine metadata into the
    # catalog store, and how long one caller's visible catalog tree is reused.
    CATALOG_SYNC_INTERVAL_SECONDS: int = 300
    CATALOG_VISIBILITY_CACHE_SECONDS: int = 60
    #: Where this process reaches a catalog source host when it connects itself
    #: (metadata reads, notebook write-back) and that differs from the engine's
    #: address. Deployment topology, as JSON: a backend run on the host reaches a
    #: compose-network source by another name, e.g.
    #: ``{"catalog-test-postgres": "lakespace-catalog-test-postgres.orb.local"}``.
    #: Empty when the backend shares the engine's network.
    CATALOG_DIRECT_HOSTS: dict[str, str] = Field(default_factory=dict)
    #: The Ed25519 key LakeSpace signs identity assertions to the LakeSpace gateway with
    #: (docs/architecture/native-engine/IDENTITY_ASSERTION.md): the standard
    #: base64 of the 32-byte private key, and the ``kid`` the gateway holds its
    #: public key under. Read only where the LakeSpace engine opens gateway
    #: sessions; StarRocks is the engine until the W5 cutover.
    LAKESPACE_ASSERTION_SIGNING_KEY: SecretStr = SecretStr("")
    LAKESPACE_ASSERTION_KEY_ID: str = ""
    #: The syntax analysis service and its role, which holds no privilege
    #: (W5 R11, STATEMENT_ANALYSIS.md): the gateway lets it ask only for
    #: analysis that reads no catalog and no data. Anything that binds names
    #: uses the caller's session instead.
    LAKESPACE_SYNTAX_ANALYSIS_PRINCIPAL: str = "svc_syntax"
    LAKESPACE_SYNTAX_ANALYSIS_ROLE: str = "syntax_analysis"
    #: The AI Search service and its role (W5 R1): on the gateway it builds
    #: the search projections and reads them for ranking. Its role owns the
    #: projection schema and needs ``SELECT`` on each index's source; every
    #: hit is read again from the source as the caller before it is returned.
    LAKESPACE_AI_SEARCH_PRINCIPAL: str = "svc_ai_search"
    LAKESPACE_AI_SEARCH_ROLE: str = "ai_search"
    #: The gateway database (a catalog the deployment configures) that holds
    #: the app's derived tables: Feature View tables and AI Search projections.
    LAKESPACE_ENGINE_DATABASE: str = "lake"
    # Public Ed25519 callback keys scoped to this deployment and gateway workload.
    LAKESPACE_GATEWAY_CALLBACK_KEYS: dict[str, str] = Field(default_factory=dict)
    LAKESPACE_TENANT: str = ""
    #: The engine this deployment runs governed SQL on (``current_engine()``).
    #: ``starrocks`` until the W5 cutover. ``nova`` runs caller sessions on the
    #: Rust gateway (docs/architecture/production-refactor/
    #: ENGINE_PORT_CUTOVER_AUDIT.md lists which paths serve it) and needs the
    #: gateway location and the assertion key above; a process refuses to
    #: start without them.
    LAKESPACE_ENGINE: Literal["starrocks", "nova"] = "starrocks"
    #: The gateway's Flight SQL endpoint on the internal network:
    #: ``grpc+tls://host:port``. Plain ``grpc://`` is accepted for a loopback
    #: host only.
    LAKESPACE_GATEWAY_LOCATION: str = ""
    #: PEM file with the CA certificates the gateway's TLS certificate chains
    #: to. Empty uses the system's trusted roots.
    LAKESPACE_GATEWAY_TLS_ROOT_CERTS: str = ""
    LAKESPACE_GATEWAY_TIMEOUT_SECONDS: float = Field(default=30.0, gt=0, le=600)

    # --- Centralized authorization (Apache Ranger) ---
    # Ranger is always on: every session activates exactly one named role and
    # user data access is governed by Ranger policies through the patched FE.
    RANGER_ADMIN_URL: str = "http://localhost:6080"
    RANGER_SERVICE_NAME: str = "nova_starrocks"
    RANGER_USERNAME: str = "admin"
    RANGER_PASSWORD: str = ""
    RANGER_TLS_VERIFY: bool = True
    RANGER_CONNECT_TIMEOUT_SECONDS: float = 3.0
    RANGER_READ_TIMEOUT_SECONDS: float = 10.0
    RANGER_MAX_RETRIES: int = 2
    RANGER_RETRY_BACKOFF_SECONDS: float = 0.25
    RANGER_RETRY_MAX_BACKOFF_SECONDS: float = 2.0
    RANGER_MANAGED_POLICY_PREFIX: str = "nova-managed"
    RANGER_POLICY_PROPAGATION_SECONDS: float = 30.0

    # --- Internal machine-to-machine channel (/api/v1/internal/*) ---
    # Pre-shared secret for callers with no LakeSpace session (e.g. the Java UDF
    # bridge). No default on purpose: unset means the internal endpoints fail
    # closed (503). Configure via env/secret manager, never commit a value.
    LAKESPACE_INTERNAL_TOKEN: str = ""
    #: Comma-separated peer addresses allowed to reach internal endpoints in
    #: addition to loopback. Empty means loopback only.
    LAKESPACE_INTERNAL_TRUSTED_PROXY: str = ""

    # ── LakeSpace Notebook runtimes (docs/arch-20-nova-notebook.md) ─────────────
    #: The OpenSandbox lifecycle server that creates one sandbox per active
    #: notebook runtime (``host:port``). Only the backend talks to it.
    OPENSANDBOX_DOMAIN: str = "127.0.0.1:8090"
    #: API key of that server (``LAKESPACE_OPENSANDBOX_API_KEY`` in docker/.env).
    #: No default: unset means notebook runtimes cannot start (fail closed).
    OPENSANDBOX_API_KEY: str = ""
    #: Reach sandboxes through the server's proxy (topology: the backend does
    #: not need routes to sandbox ports). Set false when the backend can reach
    #: the published sandbox endpoints directly.
    OPENSANDBOX_USE_SERVER_PROXY: bool = True
    #: The runtime image every notebook sandbox starts from; pin a digest in
    #: deployment (docker/notebook-runtime).
    NOTEBOOK_RUNTIME_IMAGE: str = "lakespace-notebook-runtime:dev"
    #: The address a sandbox uses to reach LakeSpace's MySQL proxy: an IP, because a
    #: sandbox's network policy refuses every other name and address. Docker's
    #: host gateway as seen from a container: 0.250.250.254 on OrbStack,
    #: 192.168.65.254 on Docker Desktop, the bridge gateway on Linux.
    NOTEBOOK_PROXY_ADDRESS: str = ""
    #: The proxy port sandboxes connect to (the proxy's own port by default).
    NOTEBOOK_PROXY_PORT: int = Field(default=0, ge=0, le=65535)
    #: Networks notebook sandboxes connect to the proxy from. A notebook data
    #: token is accepted only from these addresses. Comma-separated CIDRs.
    NOTEBOOK_SANDBOX_NETWORKS: str = "0.250.250.0/24,192.168.65.0/24,172.17.0.0/16"
    #: Lifetime of a notebook data token. The runtime renews it before it runs
    #: a cell, so a long-lived runtime never holds an old one.
    NOTEBOOK_DATA_TOKEN_TTL_SECONDS: int = Field(default=1800, ge=300, le=3600)
    #: Live runtimes on this deployment and per user; each holds a container.
    NOTEBOOK_MAX_ACTIVE_RUNTIMES: int = Field(default=3, ge=1, le=200)
    NOTEBOOK_MAX_RUNTIMES_PER_USER: int = Field(default=2, ge=1, le=50)
    #: Resources of one runtime sandbox (Docker CPU quota and memory limit).
    NOTEBOOK_RUNTIME_CPU: str = "1"
    NOTEBOOK_RUNTIME_MEMORY: str = "1Gi"
    #: DuckDB memory budget inside a runtime; keep it below the sandbox memory.
    NOTEBOOK_DUCKDB_MEMORY_LIMIT: str = "512MB"
    NOTEBOOK_DUCKDB_THREADS: int = Field(default=2, ge=1, le=64)
    #: A runtime with no execution for this long is stopped (files and the
    #: package list stay; variables are cleared).
    NOTEBOOK_IDLE_TIMEOUT_SECONDS: int = Field(default=1200, ge=120, le=86_400)
    #: Longest a runtime lives, active or not.
    NOTEBOOK_MAX_LIFETIME_SECONDS: int = Field(default=14_400, ge=600, le=86_400)
    #: Longest one cell runs before it is interrupted; a kernel that does not
    #: stop within the grace period is restarted.
    NOTEBOOK_CELL_TIMEOUT_SECONDS: int = Field(default=300, ge=10, le=86_400)
    NOTEBOOK_INTERRUPT_GRACE_SECONDS: int = Field(default=15, ge=1, le=300)
    #: Budget for creating a sandbox and bootstrapping its kernel.
    NOTEBOOK_START_TIMEOUT_SECONDS: int = Field(default=180, ge=30, le=1800)
    #: Output kept for one execution; more is truncated with a marker. Room
    #: for interactive charts, which embed their library (plotly is ~4.5 MB).
    NOTEBOOK_OUTPUT_MAX_BYTES: int = Field(default=16 * 1024 * 1024, ge=65_536, le=64 * 1024**2)
    #: Rows a table output previews.
    NOTEBOOK_PREVIEW_ROWS: int = Field(default=100, ge=10, le=1000)
    #: Packages users may add to a notebook, as ``name`` or ``name<specifier>``
    #: (comma-separated). Anything else is refused before pip runs.
    NOTEBOOK_PACKAGE_ALLOWLIST: str = (
        "scikit-learn,scipy,statsmodels,seaborn,plotly,altair,openpyxl,xlsxwriter,"
        "pyyaml,tabulate,tqdm,networkx,sqlglot,prophet,xgboost,lightgbm,pygwalker,bokeh,"
        "folium,polars"
    )
    #: Largest dataset one notebook write (con.write, con.merge_into, con.put)
    #: hands to LakeSpace, in rows and in Parquet bytes.
    NOTEBOOK_WRITE_MAX_ROWS: int = Field(default=1_000_000, ge=1_000, le=50_000_000)
    NOTEBOOK_WRITE_MAX_BYTES: int = Field(
        default=200 * 1024**2, ge=1024**2, le=4 * 1024**3
    )
    #: Package indexes a sandbox may reach while an approved install runs.
    NOTEBOOK_PACKAGE_INDEX_HOSTS: str = "pypi.org,files.pythonhosted.org"
    # ── LakeSpace Streams (docs/sql_docs/13-nova-streams.md) ────────────────────
    #: The dedicated account that commits captured writes to stream sources
    #: together with their change journal (scripts/provision_stream_writer.py).
    #: Unset means Streams cannot be created (fail closed).
    STREAM_WRITER_USER: str = ""
    STREAM_WRITER_PASSWORD: str = ""
    STREAM_WRITER_ROLE: str = ""
    #: How long a process trusts its list of stream sources and stream names.
    #: Registration waits this long before taking a source's baseline.
    STREAM_REGISTRY_CACHE_SECONDS: float = Field(default=3.0, ge=0.5, le=60)
    #: How long registration waits for Ranger to grant the writer a new source.
    STREAM_WRITER_GRANT_WAIT_SECONDS: float = Field(default=120.0, ge=5, le=900)
    #: How long a write waits for another captured write to the same source.
    STREAM_WRITE_LOCK_WAIT_SECONDS: float = Field(default=30.0, ge=1, le=600)
    #: Largest captured write and largest stream read, in rows; larger is refused.
    STREAM_WRITE_MAX_ROWS: int = Field(default=50_000, ge=1, le=1_000_000)
    STREAM_READ_MAX_ROWS: int = Field(default=100_000, ge=1, le=2_000_000)
    #: Shortest gap between two stream-triggered runs of one task (Snowflake: 30 s,
    #: configurable down to 10 s).
    STREAM_TRIGGER_MIN_INTERVAL_SECONDS: int = Field(default=30, ge=10, le=86_400)
    #: How long unconsumed changes are kept for a stream. A stream whose oldest
    #: unconsumed change is older becomes STALE (recreate it) and its changes are
    #: released (Snowflake's 14-day maximum extension).
    STREAM_RETENTION_DAYS: int = Field(default=14, ge=1, le=90)
    #: How often the scheduler marks stale streams, trims consumed journal rows
    #: and refreshes the stream gauges.
    STREAM_MAINTENANCE_INTERVAL_SECONDS: int = Field(default=300, ge=30, le=86_400)
    #: Most live streams one role may own, and most distinct tables those
    #: streams may keep under change capture. CREATE STREAM beyond either is
    #: refused with STREAM_QUOTA_EXCEEDED.
    STREAM_MAX_STREAMS_PER_ROLE: int = Field(default=100, ge=1, le=10_000)
    STREAM_MAX_SOURCES_PER_ROLE: int = Field(default=20, ge=1, le=1_000)
    #: Longest a ``LANGUAGE PYTHON`` task runs (package installs included)
    #: before it is stopped and its node fails. The task's sandbox uses the
    #: notebook runtime image and resources above.
    TASK_PYTHON_TIMEOUT_SECONDS: int = Field(default=3600, ge=60, le=86_400)

    # --- ML execution ---
    ML_MYSQL_BATCH_SIZE: int = 4096
    ML_INTERACTIVE_TIMEOUT_SECONDS: float = 10.0
    ML_BALANCED_TIMEOUT_SECONDS: float = 60.0
    ML_BEST_TIMEOUT_SECONDS: float = 300.0
    ML_MAX_INTERACTIVE_ROWS: int = 500_000
    ML_MAX_INTERACTIVE_BYTES: int = 512 * 1024 * 1024
    ML_MAX_BALANCED_ROWS: int = 2_000_000
    ML_MAX_BALANCED_BYTES: int = 2 * 1024 * 1024 * 1024
    ML_MAX_BEST_ROWS: int = 10_000_000
    ML_MAX_BEST_BYTES: int = 8 * 1024 * 1024 * 1024
    ML_MAX_CONCURRENCY: int = 2
    #: Where model training runs. ``local`` trains in the process that received
    #: the request. ``worker`` queues it for ``lakespace-worker``, which trains as
    #: the caller while the caller's session is live; requests without a
    #: session still train locally.
    ML_TRAINING_EXECUTOR: Literal["local", "worker"] = "local"
    #: How long a queued training job may wait for a worker before it is
    #: withdrawn and the caller is told no worker is running.
    ML_JOB_QUEUE_TIMEOUT_SECONDS: float = 30.0
    ML_JOB_POLL_SECONDS: float = 0.25
    ML_WORKER_PROCESSES: int = 2
    ML_ARTIFACT_STORAGE_CONNECTION: str = "production"
    ML_ARTIFACT_PREFIX: str = "nova/ml-artifacts"
    ML_MODEL_CACHE_MAX_MODELS: int = 32
    ML_MODEL_CACHE_MAX_BYTES: int = 1024 * 1024 * 1024
    ML_MODEL_CACHE_MEMORY_MULTIPLIER: float = 4.0
    ML_MODEL_CACHE_TTL_SECONDS: int = 900
    ML_EPHEMERAL_TTL_SECONDS: int = 1800
    ML_EPHEMERAL_MAX_ENTRIES: int = 32
    ML_EPHEMERAL_MAX_MEMORY_BYTES: int = 64 * 1024 * 1024
    ML_SQL_RESULT_MAX_ROWS: int = 100_000
    ML_RANDOM_SEED: int = 42
    # Road distances for route_optimization (an OSRM server's table service). The
    # public server receives the stops' coordinates; point it at a self-hosted OSRM
    # to keep them inside the deployment. Empty uses great-circle distances.
    ROUTING_OSRM_URL: str = "https://router.project-osrm.org"
    # Contact (an https URL or an email) appended to the User-Agent of public
    # content requests from Studio pages. Wikimedia Commons refuses clients that
    # do not identify themselves; a generic name is sent when this is empty.
    PUBLIC_CONTENT_CONTACT_URL: str = ""
    ML_INFERENCE_BATCH_ROWS: int = 4096
    ML_WORKER_RESULT_MAX_BYTES: int = 1024 * 1024
    ML_INFERENCE_MAX_BATCH_BYTES: int = 16 * 1024 * 1024
    ML_RESULT_INLINE_MAX_ROWS: int = 100_000
    ML_RESULT_INLINE_MAX_BYTES: int = 64 * 1024 * 1024
    ML_DENSE_MATRIX_MAX_BYTES: int = 256 * 1024 * 1024
    ML_MAX_CATEGORIES: int = 100
    ML_FINALIZE_RESERVE_SECONDS: float = 2.0
    ML_EPHEMERAL_CLEANUP_INTERVAL_SECONDS: float = 60.0

    # --- MinIO / S3 (default storage) ---
    S3_ENDPOINT: str = "http://localhost:9000"
    S3_ACCESS_KEY: str = "minioadmin"
    S3_SECRET_KEY: str = "minioadmin"
    S3_BUCKET: str = "nova-stages"
    LAKESPACE_CONFIG_PATH: str = str(
        Path(__file__).resolve().parents[3] / "docker" / "lakespace.yaml"
    )

    # --- CORS ---
    CORS_ORIGINS: list[str] = ["http://localhost:3000", "http://localhost:5173"]

    # --- App ---
    DEBUG: bool = False
    LOG_LEVEL: str = "INFO"

    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", hide_input_in_errors=True,
    )

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls: type[BaseSettings],
        init_settings: PydanticBaseSettingsSource,
        env_settings: PydanticBaseSettingsSource,
        dotenv_settings: PydanticBaseSettingsSource,
        file_secret_settings: PydanticBaseSettingsSource,
    ) -> tuple[PydanticBaseSettingsSource, ...]:
        if isinstance(dotenv_settings, DotEnvSettingsSource):
            # The shared dev file has two owners. Keep unknown keys forbidden,
            # including operator credentials and misspelled metadata settings.
            metadata_keys = {
                f"lakespace_metadata_{name}" for name in MetadataRuntimeSettings.model_fields
            }
            dotenv_settings.env_vars = {
                key: value for key, value in dotenv_settings.env_vars.items()
                if key.casefold() not in metadata_keys
            }
        return init_settings, env_settings, dotenv_settings, file_secret_settings


refuse_renamed_settings()
settings = Settings()


@dataclass(frozen=True)
class StorageConnectionConfig:
    name: str
    type: str
    endpoint: str
    bucket: str
    access_key: str
    secret_key: str
    region: str = ""
    path_style: bool = True
    ssl: bool = False
    #: Optional external secret reference. When set, `access_key`/`secret_key`
    #: here are placeholders only and are never used to authenticate: the
    #: value is fetched from the provider named by the reference. Reference-only
    #: by design — LakeSpace persists the reference, never the value (NOVA-58).
    secret_ref: str = ""


@dataclass(frozen=True)
class WorkspaceStorageConfig:
    storage_connection: str = "production"
    base_prefix: str = "workspaces"


@dataclass(frozen=True)
class EngineConfig:
    deployment_mode: str | None = None
    feature_overrides: tuple[tuple[str, bool], ...] = ()

    @classmethod
    def from_mapping(cls, config: dict[str, Any]) -> EngineConfig:
        from app.sql_frontend.capabilities.starrocks import validate_overrides

        mode = config.get("deployment_mode")
        if mode not in {None, "shared_data", "shared_nothing"}:
            raise ValueError("Invalid SQL frontend engine deployment mode")
        overrides = config.get("feature_overrides", {})
        if not isinstance(overrides, dict):
            raise ValueError("Engine feature overrides must be a mapping")
        validate_overrides(overrides)
        return cls(mode, tuple(sorted(overrides.items())))


@dataclass(frozen=True)
class LakeSpaceAppConfig:
    storage_connections: dict[str, StorageConnectionConfig]
    workspace: WorkspaceStorageConfig
    engine: EngineConfig = field(default_factory=EngineConfig)


_ENV_PATTERN = re.compile(r"\$\{([^}]+)\}")


def _substitute_env(value: Any) -> Any:
    if isinstance(value, str):
        return _ENV_PATTERN.sub(lambda match: os.getenv(match.group(1), ""), value)
    if isinstance(value, dict):
        return {k: _substitute_env(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_substitute_env(v) for v in value]
    return value


def _resolve_endpoint(endpoint: str) -> str:
    if not endpoint:
        return endpoint

    parsed = urlparse(endpoint)
    if parsed.hostname not in {"minio"}:
        return endpoint

    # When backend runs on the host machine, docker-internal names like
    # `minio` are not resolvable. Prefer the host-side env endpoint if present.
    if settings.S3_ENDPOINT:
        return settings.S3_ENDPOINT
    return endpoint


def to_docker_endpoint(endpoint: str) -> str:
    """Convert a host-side endpoint back to docker-internal for StarRocks.

    e.g. http://127.0.0.1:9000 → http://minio:9000
    StarRocks runs inside Docker and can only resolve docker-internal hostnames.
    """
    if not endpoint:
        return endpoint
    parsed = urlparse(endpoint)
    # Map localhost/127.0.0.1 → minio (the Docker service name)
    if parsed.hostname in {"127.0.0.1", "localhost", "0.0.0.0"}:
        port = parsed.port or 9000
        return f"{parsed.scheme}://minio:{port}"
    return endpoint


@lru_cache(maxsize=1)
def load_lakespace_app_config() -> LakeSpaceAppConfig:
    path = Path(settings.LAKESPACE_CONFIG_PATH)
    if not path.exists():
        return LakeSpaceAppConfig(
            storage_connections={
                "production": StorageConnectionConfig(
                    name="production",
                    type="minio",
                    endpoint=settings.S3_ENDPOINT,
                    bucket=settings.S3_BUCKET,
                    access_key=settings.S3_ACCESS_KEY,
                    secret_key=settings.S3_SECRET_KEY,
                )
            },
            workspace=WorkspaceStorageConfig(),
        )

    with path.open("r", encoding="utf-8") as handle:
        raw = yaml.safe_load(handle) or {}

    parsed = _substitute_env(raw)
    storage_connections = {}
    for name, cfg in parsed.get("storage", {}).get("connections", {}).items():
        storage_connections[name] = StorageConnectionConfig(
            name=name,
            type=cfg.get("type", "minio"),
            endpoint=_resolve_endpoint(cfg.get("endpoint", "")) or settings.S3_ENDPOINT,
            bucket=cfg.get("bucket", "") or settings.S3_BUCKET,
            access_key=cfg.get("access_key", "") or settings.S3_ACCESS_KEY,
            secret_key=cfg.get("secret_key", "") or settings.S3_SECRET_KEY,
            region=cfg.get("region", ""),
            path_style=bool(cfg.get("path_style", True)),
            ssl=bool(cfg.get("ssl", False)),
            secret_ref=cfg.get("secret_ref", "") or "",
        )

    if not storage_connections:
        storage_connections["production"] = StorageConnectionConfig(
            name="production",
            type="minio",
            endpoint=settings.S3_ENDPOINT,
            bucket=settings.S3_BUCKET,
            access_key=settings.S3_ACCESS_KEY,
            secret_key=settings.S3_SECRET_KEY,
        )

    workspace_cfg = parsed.get("workspace", {})
    workspace = WorkspaceStorageConfig(
        storage_connection=workspace_cfg.get("storage_connection", "production"),
        base_prefix=workspace_cfg.get("base_prefix", "workspaces"),
    )
    return LakeSpaceAppConfig(
        storage_connections=storage_connections,
        workspace=workspace,
        engine=EngineConfig.from_mapping(parsed.get("sql_frontend", {}).get("engine", {})),
    )


def reload_lakespace_app_config() -> LakeSpaceAppConfig:
    from app.sql_frontend.capabilities.starrocks import capability_provider

    load_lakespace_app_config.cache_clear()
    capability_provider.invalidate()
    return load_lakespace_app_config()


def get_storage_connection(name: str | None) -> StorageConnectionConfig:
    """Look up a connection by name, falling back to the workspace default.

    ``None`` (or an unknown name) resolves to the default connection, which is
    what callers that have no stage context want.
    """
    config = load_lakespace_app_config()
    if name is not None and name in config.storage_connections:
        return config.storage_connections[name]
    return next(iter(config.storage_connections.values()))


def require_storage_connection(name: str) -> StorageConnectionConfig:
    """Resolve an explicit registration without borrowing the default credentials."""
    connection = load_lakespace_app_config().storage_connections.get(name)
    if connection is None:
        raise ValueError("Storage connection is not configured")
    return connection
