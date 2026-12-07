# LakeSpace Notebook runtime image.
#
# A lean Python kernel for one notebook runtime: Jupyter server + ipykernel,
# DuckDB with its preinstalled extensions, the dataframe stack and the trusted
# lakespace_runtime bootstrap. OpenSandbox injects execd at start; execd drives the
# kernel through the loopback Jupyter server. See docs/arch-20-nova-notebook.md.
FROM python:3.12-slim@sha256:5e2bdb1b0d542d5039cffb8181c65930093949194a65c365dfb1b0fe13a4fa5b

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    MPLBACKEND=module://matplotlib_inline.backend_inline \
    LAKESPACE_DUCKDB_EXTENSION_DIR=/opt/lakespace/duckdb-extensions \
    PYTHONPATH=/opt/lakespace/lib \
    JUPYTER_PORT=8888 \
    JUPYTER_HOST=http://127.0.0.1:8888

COPY requirements.lock /opt/lakespace/requirements.lock
RUN python -m pip install --require-hashes --no-deps -r /opt/lakespace/requirements.lock \
 && python -m ipykernel install --sys-prefix --name nova-python --display-name "Python (LakeSpace)"

# Packages a notebook adds may not replace the runtime's own libraries (a user
# DuckDB 1.x would shadow 2.0 at the next start and break the runtime): every
# install runs under these pins.
RUN python -m pip freeze --all > /opt/lakespace/runtime-constraints.txt

# DuckDB extensions are code: install the approved set at build time from the
# official repository; the kernel never auto-installs or loads others.
RUN python - <<'PY'
import duckdb, os
d = os.environ["LAKESPACE_DUCKDB_EXTENSION_DIR"]
os.makedirs(d, exist_ok=True)
con = duckdb.connect(config={"extension_directory": d})
for ext in ("mysql", "parquet", "json"):
    con.install_extension(ext)
    con.load_extension(ext)
print(con.sql("select extension_name, installed, extension_version from duckdb_extensions() where installed").fetchall())
PY

COPY lakespace_runtime /opt/lakespace/lib/lakespace_runtime
COPY lakespace /opt/lakespace/lib/lakespace
# Old package names kept for one release so saved notebooks still run.
COPY compat/ /opt/lakespace/lib/
COPY tests /opt/lakespace/tests
COPY entrypoint.sh /opt/lakespace/entrypoint.sh

RUN useradd --create-home --uid 1000 --shell /usr/sbin/nologin nova \
 && mkdir -p /workspace /tmp/nova \
 && chown -R nova:nova /workspace /tmp/nova \
 && chmod -R a-w /opt/lakespace/lib /opt/lakespace/duckdb-extensions

USER nova
WORKDIR /workspace
ENTRYPOINT ["/opt/lakespace/entrypoint.sh"]
