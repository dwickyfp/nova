#!/usr/bin/env bash
# Write gate: Iceberg Java 1.12 reads back tables LakeSpace wrote into the test
# stack's Polaris catalog (see ReadBack.java). Credentials are loaded from
# $LAKESPACE_ENGINE_TEST_STACK_ENV (default engine/test-stack/.env) into this
# process only and never printed.
#
# Usage: engine/fixtures/readback.sh out-dir [--interop-append ns.table] ns.table...
set -euo pipefail
engine="$(cd "$(dirname "$0")/.." && pwd)"
set -a; . "${LAKESPACE_ENGINE_TEST_STACK_ENV:-$engine/test-stack/.env}"; set +a
tools="$engine/.tools"
mvn="$tools/apache-maven-3.9.11/bin/mvn"
[ -x "$mvn" ] || { echo "run engine/fixtures/generate.sh once to install Maven" >&2; exit 1; }
proj="$engine/fixtures/iceberg-java"
# Jars generate.sh resolved through a mirror (LAKESPACE_MAVEN_MIRROR) are recorded
# under that mirror; an offline resolve needs the same settings to use them.
settings=()
[ -f "$tools/settings.xml" ] && settings=(-s "$tools/settings.xml")
(cd "$proj" && "$mvn" -q -B -o ${settings[@]+"${settings[@]}"} -Dmaven.repo.local="$tools/m2" \
  dependency:build-classpath -Dmdep.outputFile=cp.txt)
classes="$engine/target/fixtures-classes"
mkdir -p "$classes"
javac -d "$classes" -cp "$(cat "$proj/cp.txt")" "$proj"/src/main/java/lakespace/fixtures/*.java
exec java -cp "$classes:$(cat "$proj/cp.txt")" lakespace.fixtures.ReadBack "$@"
