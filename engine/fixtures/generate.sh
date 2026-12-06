#!/usr/bin/env bash
# Regenerates the Iceberg test tables and their Iceberg Java reference results.
# Needs a JDK 17+ on PATH or in JAVA_HOME. Downloads Maven and the Iceberg Java
# jars into engine/.tools on first use. No containers, no network services.
#
# Usage: engine/fixtures/generate.sh [output-dir]   (default: engine/target/fixtures)
#        engine/fixtures/generate.sh --polaris      (writes into the Polaris + MinIO test
#        stack named by LAKESPACE_ENGINE_TEST_STACK_ENV, default engine/test-stack/.env;
#        references go to engine/target/fixtures-polaris)
set -euo pipefail
engine="$(cd "$(dirname "$0")/.." && pwd)"
mode=""
if [ "${1:-}" = "--polaris" ]; then
  mode="--polaris"
  out="$engine/target/fixtures-polaris"
  # Credentials stay in the environment of the Java process only.
  set -a; . "${LAKESPACE_ENGINE_TEST_STACK_ENV:-$engine/test-stack/.env}"; set +a
else
  out="${1:-$engine/target/fixtures}"
fi
. "$engine/fixtures/maven.sh"
proj="$engine/fixtures/iceberg-java"
classpath "$proj"
classes="$engine/target/fixtures-classes"
mkdir -p "$classes"
javac -d "$classes" -cp "$(cat "$proj/cp.txt")" "$proj"/src/main/java/lakespace/fixtures/*.java
rm -rf "$out"
java -cp "$classes:$(cat "$proj/cp.txt")" lakespace.fixtures.FixtureGen "$out" $mode
echo "fixtures written to $out"
