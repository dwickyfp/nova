#!/bin/sh
# M1 acceptance for the catalog stack (run after ./bootstrap.sh). Proves:
# persistence across a Polaris restart; per-function privileges; vended
# credentials that are short-lived and scoped to the loaded table's location
# and its principal's operations. Prints results only, never a secret.
# Evidence: ./acceptance.json (no secrets).
set -eu
cd "$(dirname "$0")"
set -a; . ./.env; . ./principals.env; set +a
exec python3 -I - <<'PY'
import json, os, subprocess, time, urllib.error, urllib.parse, urllib.request, uuid

api = os.environ["LAKESPACE_CATALOG_POLARIS_URI"].removesuffix("/api/catalog")
health = api.replace("28201", "28202") + "/q/health/ready"
cat = os.environ["LAKESPACE_CATALOG_NAME"]
C = f"/api/catalog/v1/{cat}"
VEND = {"X-Iceberg-Access-Delegation": "vended-credentials"}
results = []

def check(name, ok, detail=""):
    results.append({"check": name, "pass": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""))

def call(method, path, body=None, token=None, form=None, headers=None):
    data, h = None, {"Polaris-Realm": os.environ["LAKESPACE_POLARIS_REALM"], **(headers or {})}
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        h["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    if token:
        h["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(api + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        return e.code, None

def token(client_id, secret):
    s, b = call("POST", "/api/catalog/v1/oauth/tokens", form={
        "grant_type": "client_credentials", "client_id": client_id,
        "client_secret": secret, "scope": "PRINCIPAL_ROLE:ALL"})
    return b["access_token"] if s == 200 else None

def principal(name):
    k = name.upper()
    return token(os.environ[f"{k}_CLIENT_ID"], os.environ[f"{k}_CLIENT_SECRET"])

def wait_ready():
    for _ in range(120):
        try:
            urllib.request.urlopen(health, timeout=2)
            return True
        except Exception:
            time.sleep(2)
    return False

def s3(creds, op, key):
    """PUT or GET `key` on the engines' S3 endpoint with vended credentials,
    signed by curl. Credentials go through curl's config on stdin, never on a
    command line. Returns the HTTP status."""
    cfg = 'user = "{}:{}"\nheader = "x-amz-security-token: {}"\n'.format(
        creds["s3.access-key-id"], creds["s3.secret-access-key"], creds["s3.session-token"])
    url = creds.get("s3.endpoint", os.environ["LAKESPACE_CATALOG_S3_ENDPOINT"]).rstrip("/") + "/" + key
    args = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-K", "-",
            "--aws-sigv4", "aws:amz:us-east-1:s3"]
    if op == "put":
        args += ["-X", "PUT", "--data-binary", "lakespace"]
    r = subprocess.run(args + [url], input=cfg, capture_output=True, text=True)
    return int(r.stdout or 0)

def vended(tok, ns, table):
    s, b = call("GET", f"{C}/namespaces/{ns}/tables/{table}", token=tok, headers=VEND)
    if s != 200:
        return s, None, None
    creds = dict(b.get("config") or {})
    for sc in b.get("storage-credentials") or []:
        creds.update(sc.get("config") or {})
    return s, creds, b["metadata"]["location"]

def key(location, name):
    return location.removeprefix("s3://") + "/data/" + name

# ---- Persistence: Polaris keeps the catalog in PostgreSQL ----
subprocess.run(["docker", "compose", "restart", "polaris"], check=True,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
check("polaris ready after restart", wait_ready())
root = token("root", os.environ["POLARIS_ROOT_SECRET"])
s, _ = call("GET", f"/api/management/v1/catalogs/{cat}", token=root)
check("catalog survives a Polaris restart", s == 200, f"HTTP {s}")

planner, executor, writer, maint = (principal(p) for p in
    ("lakespace_planner", "lakespace_executor", "lakespace_writer", "lakespace_maintenance"))
check("every engine principal authenticates", all((planner, executor, writer, maint)))

# ---- Per-function privileges ----
ns = "acceptance_" + uuid.uuid4().hex[:8]
s, _ = call("POST", f"{C}/namespaces", token=executor, body={"namespace": [ns]})
check("executor cannot create a namespace", s == 403, f"HTTP {s}")
s, _ = call("POST", f"{C}/namespaces", token=writer, body={"namespace": [ns]})
check("writer creates a namespace", s == 200, f"HTTP {s}")
schema = {"type": "struct", "schema-id": 0, "fields": [
    {"id": 1, "name": "id", "required": True, "type": "long"}]}
for t in ("t", "u"):
    s, _ = call("POST", f"{C}/namespaces/{ns}/tables", token=writer,
                body={"name": t, "schema": schema, "properties": {"format-version": "3"}})
    check(f"writer creates table {t}", s == 200, f"HTTP {s}")
s, _ = call("POST", f"{C}/namespaces/{ns}/tables", token=executor,
            body={"name": "x", "schema": schema})
check("executor cannot create a table", s == 403, f"HTTP {s}")
s, _ = call("POST", f"{C}/namespaces/{ns}/tables", token=planner,
            body={"name": "x", "schema": schema})
check("planner cannot create a table", s == 403, f"HTTP {s}")
s, b = call("GET", f"{C}/namespaces/{ns}/tables", token=planner)
check("planner lists tables", s == 200 and len(b["identifiers"]) == 2, f"HTTP {s}")
s, _ = call("DELETE", f"{C}/namespaces/{ns}/tables/u", token=maint)
check("maintenance cannot drop a table", s == 403, f"HTTP {s}")

# ---- Maintenance policies (M4-002) ----
padmin = principal("lakespace_policy_admin")
P = C.replace("/api/catalog/v1/", "/api/catalog/polaris/v1/")
policy = {"name": "expiry", "type": "system.snapshot-expiry", "content": json.dumps(
    {"version": "2025-02-03", "enable": True, "config": {"min_snapshot_to_keep": 2}})}
for who, tok in (("writer", writer), ("maintenance", maint)):
    s, _ = call("POST", f"{P}/namespaces/{ns}/policies", token=tok, body=policy)
    check(f"{who} cannot create a policy", s == 403, f"HTTP {s}")
s, _ = call("POST", f"{P}/namespaces/{ns}/policies", token=padmin, body=policy)
check("policy admin creates a policy", s == 200, f"HTTP {s}")
s, _ = call("PUT", f"{P}/namespaces/{ns}/policies/expiry/mappings", token=maint,
            body={"target": {"type": "table-like", "path": [ns, "t"]}})
check("maintenance cannot attach a policy", s == 403, f"HTTP {s}")
s, _ = call("PUT", f"{P}/namespaces/{ns}/policies/expiry/mappings", token=padmin,
            body={"target": {"type": "table-like", "path": [ns, "t"]}})
check("policy admin attaches it to a table", s == 204, f"HTTP {s}")
s, b = call("GET", f"{P}/applicable-policies?namespace={ns}&target-name=t", token=maint)
names = [p["name"] for p in (b or {}).get("applicable-policies", [])]
check("maintenance reads the table's applicable policies", s == 200 and names == ["expiry"],
      f"HTTP {s} {names}")
s, _ = call("DELETE", f"{P}/namespaces/{ns}/policies/expiry?detach-all=true", token=padmin)
check("policy admin drops it", s == 204, f"HTTP {s}")

# ---- Vended credentials ----
s, wc, t_loc = vended(writer, ns, "t")
_, _, u_loc = vended(writer, ns, "u")
have = wc is not None and all(k in wc for k in
    ("s3.access-key-id", "s3.secret-access-key", "s3.session-token"))
check("writer gets vended STS credentials", have, f"HTTP {s}")
if have:
    exp = int(wc.get("s3.session-token-expires-at-ms", "0"))
    left = (exp / 1000 - time.time()) / 60
    check("vended credentials expire within an hour", 0 < left <= 61, f"{left:.0f} min left")
    check("vended key is not Polaris's own key",
          wc["s3.access-key-id"] != os.environ["POLARIS_S3_ACCESS_KEY"])
    st = s3(wc, "put", key(t_loc, "w.txt"))
    check("writer writes in its table's location", st == 200, f"HTTP {st}")
    st = s3(wc, "put", key(u_loc, "w.txt"))
    check("writer cannot write in another table's location", st == 403, f"HTTP {st}")
    st = s3(wc, "put", os.environ["LAKE_BUCKET"] + "/elsewhere/w.txt")
    check("writer cannot write outside the warehouse", st == 403, f"HTTP {st}")
_, wc_u, _ = vended(writer, ns, "u")
s, ec, _ = vended(executor, ns, "t")
check("executor gets vended credentials", ec is not None, f"HTTP {s}")
if ec and have:
    st = s3(ec, "get", key(t_loc, "w.txt"))
    check("executor reads its table's files", st == 200, f"HTTP {st}")
    st = s3(ec, "put", key(t_loc, "e.txt"))
    check("executor cannot write", st == 403, f"HTTP {st}")
    # Another table's file that exists, read with the executor's key for t.
    st = s3(wc_u, "put", key(u_loc, "u.txt"))
    check("writer of u writes u's file", st == 200, f"HTTP {st}")
    st = s3(ec, "get", key(u_loc, "u.txt"))
    check("executor cannot read another table's files", st == 403, f"HTTP {st}")

failed = [r for r in results if not r["pass"]]
with open("acceptance.json", "w") as f:
    json.dump({"namespace": ns, "checks": results, "failed": len(failed)}, f, indent=1)
print(f"{len(results) - len(failed)}/{len(results)} checks passed")
raise SystemExit(1 if failed else 0)
PY
