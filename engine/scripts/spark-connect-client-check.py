"""Spark Connect client check (M7-S0): the official PySpark client,
unmodified, against a `lakespace-gateway` binary it starts on loopback.

Needs a Python virtual environment with `pyspark-client==4.3.0` and
`cryptography` (no Spark distribution or JVM):

    python -m venv .spark-venv
    .spark-venv/bin/pip install pyspark-client==4.3.0 cryptography
    .spark-venv/bin/python -I engine/scripts/spark-connect-client-check.py \
        target/debug/lakespace-gateway <scratch dir>

It writes a Parquet table, a gateway configuration with a fresh assertion
key, signs assertions, and checks sign-in, the analyst's row filter and
mask, schema, collect, toPandas, printSchema, explain, limits, refusals and
the audit records. One line per check; exits 1 on any failure.
"""

import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import time
import uuid
import contextlib

import pyarrow as pa
import pyarrow.parquet as pq
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

binary, workdir = sys.argv[1], sys.argv[2]
os.makedirs(workdir, exist_ok=True)

emp = os.path.join(workdir, "emp.parquet")
pq.write_table(
    pa.table(
        {
            "dept": pa.array(["eng", "eng", "ops"], pa.string()),
            "name": pa.array(["ana", "bo", "cy"], pa.string()),
            "salary": pa.array([300, 200, 100], pa.int32()),
        }
    ),
    emp,
)

key = Ed25519PrivateKey.generate()
public = key.public_key().public_bytes(
    serialization.Encoding.Raw, serialization.PublicFormat.Raw
)
salt = "0a0b"
pw = hashlib.sha256(bytes.fromhex(salt) + b"unused").hexdigest()
config = {
    "listen": "127.0.0.1:0",
    "tables": [
        {"name": "lakespace.public.emp", "parquet": emp},
        {"name": "lakespace.hr.pay", "parquet": emp},
    ],
    "users": [
        {"name": "alice", "salt": salt, "password_sha256": pw,
         "default_role": "analyst", "roles": ["analyst", "auditor"]}
    ],
    "roles": [
        {"name": "analyst", "grants": [{"table": "lakespace.public.emp",
          "row_filter": "dept = 'eng'", "masks": {"salary": "NULL"}}]},
        {"name": "auditor", "grants": [{"table": "lakespace.public.emp",
          "masks": {"name": "'***'"}}, {"table": "lakespace.hr.pay"}]},
    ],
    "assertion_keys": {"k1": base64.b64encode(public).decode()},
}
path = os.path.join(workdir, "gateway.json")
with open(path, "w") as f:
    json.dump(config, f)


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def assertion(role: str) -> str:
    now = int(time.time())
    header = {"alg": "EdDSA", "typ": "lakespace-assertion+jwt", "kid": "k1"}
    claims = {"iss": "lakespace-app", "aud": "lakespace-gateway", "sub": "alice",
              "kind": "user", "role": role, "scv": 7, "sid": "s-1",
              "iat": now, "exp": now + 30, "jti": str(uuid.uuid4())}
    signing = b64(json.dumps(header).encode()) + "." + b64(json.dumps(claims).encode())
    return signing + "." + b64(key.sign(signing.encode()))


audit_log = open(os.path.join(workdir, "audit.log"), "w")
gw = subprocess.Popen([binary, "--config", path], stdout=subprocess.PIPE,
                      stderr=audit_log, text=True)
port = None
for line in gw.stdout:
    if line.startswith("lakespace-gateway listening on "):
        port = line.rsplit(":", 1)[1].strip()
        break
assert port, "the gateway did not listen"

from pyspark.sql import SparkSession  # noqa: E402
from pyspark.sql import functions as F  # noqa: E402

failures = 0


def check(name, ok, detail=""):
    global failures
    print(("PASS " if ok else "FAIL ") + name + (f" :: {detail}" if detail else ""))
    if not ok:
        failures += 1


def refusal(fn):
    try:
        fn()
    except Exception as e:  # the client's own exception class
        return type(e).__name__, getattr(e, "getCondition", lambda: None)() or "", str(e).splitlines()[0][:160]
    return None


try:
    spark = SparkSession.builder.remote(
        f"sc://localhost:{port}/;token={assertion('analyst')};user_id=alice"
    ).getOrCreate()
    check("spark.version", spark.version == "4.3.0", spark.version)

    df = spark.table("emp").filter(F.col("name") != "bo").select("name", "salary")
    check("df.columns (AnalyzePlan schema)", df.columns == ["name", "salary"], str(df.columns))
    rows = [tuple(r) for r in df.collect()]
    check("collect under row filter + mask", rows == [("ana", None)], str(rows))

    all_rows = sorted(tuple(r) for r in spark.table("lakespace.public.emp").collect())
    check("3-part name, filter dept=eng", all_rows == [("eng", "ana", None), ("eng", "bo", None)], str(all_rows))

    pdf = spark.table("emp").select("name").toPandas()
    check("toPandas", list(pdf["name"]) == ["ana", "bo"] or sorted(pdf["name"]) == ["ana", "bo"], str(list(pdf["name"])))

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        df.printSchema()
    check("printSchema", "name: string" in buf.getvalue() and "salary: integer" in buf.getvalue(), buf.getvalue().strip().replace("\n", " / "))

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        df.explain()
    plan = buf.getvalue()
    check("explain (no policy expressions)", "==" in plan and "'eng'" not in plan, plan.strip().splitlines()[0])

    lit = spark.table("emp").filter((F.col("name") == "ana") | F.col("name").isin("zz", "bo")).select("name")
    check("or / isin / literal", sorted(r[0] for r in lit.collect()) == ["ana", "bo"])
    check("limit", len(spark.table("emp").limit(1).collect()) == 1)
    empty = spark.table("emp").filter(F.col("name").isNull()).collect()
    check("empty result", empty == [], str(empty))

    r = refusal(lambda: spark.table("lakespace.hr.pay").collect())
    check("policy refusal is AnalysisException", r is not None and "Analysis" in r[0], str(r))
    r = refusal(lambda: spark.sql("select 1").collect())
    check("spark.sql refused LAKESPACE_FEATURE_UNSUPPORTED", r is not None and "LAKESPACE_FEATURE_UNSUPPORTED" in (r[1] + r[2]), str(r))
    r = refusal(lambda: spark.table("emp").groupBy("dept").count().collect())
    check("groupBy refused LAKESPACE_FEATURE_UNSUPPORTED", r is not None and "LAKESPACE_FEATURE_UNSUPPORTED" in (r[1] + r[2]), str(r))
    r = refusal(lambda: spark.table("emp").selectExpr("salary + 1").collect())
    check("selectExpr refused", r is not None, str(r))
    r = refusal(lambda: spark.range(3).collect())
    check("range refused", r is not None, str(r))
    r = refusal(lambda: spark.conf.set("spark.sql.ansi.enabled", "false"))
    check("conf.set refused", r is not None, str(r))
    check("conf.get timeZone", spark.conf.get("spark.sql.session.timeZone") == "UTC", spark.conf.get("spark.sql.session.timeZone"))

    # A user_id other than the asserted principal is refused.
    other = refusal(lambda: SparkSession.builder.remote(
        f"sc://localhost:{port}/;token={assertion('analyst')};user_id=bob"
    ).create().table("emp").collect())
    check("user_id other than the principal refused", other is not None, str(other))

    spark.stop()
finally:
    gw.terminate()
    gw.wait(timeout=30)
    audit_log.close()

audit = open(os.path.join(workdir, "audit.log")).read()
records = [json.loads(line.split("lakespace-gateway audit: ", 1)[1]) for line in audit.splitlines() if "lakespace-gateway audit: " in line]
spark_ops = [r for r in records if r.get("protocol") == "spark_connect"]
check("audit: spark_connect records", len(spark_ops) > 0, f"{len(spark_ops)} records, events={sorted({r['event'] for r in spark_ops})}")
check("audit: no JWS", "eyJ" not in audit)
print(f"{failures} failure(s)")
sys.exit(1 if failures else 0)
