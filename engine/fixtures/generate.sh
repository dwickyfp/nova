#!/usr/bin/env bash
# Regenerates the Iceberg test tables and their Iceberg Java reference results.
# Needs a JDK 17+ on PATH or in JAVA_HOME. Downloads Maven and the Iceberg Java
# jars into engine/.tools on first use. No containers, no network services.
#
# Usage: engine/fixtures/generate.sh [output-dir]   (default: engine/target/fixtures)
#        engine/fixtures/generate.sh --polaris      (writes into the Polaris + MinIO test
#        stack named by NOVA_ENGINE_TEST_STACK_ENV, default engine/test-stack/.env;
#        references go to engine/target/fixtures-polaris)
set -euo pipefail
engine="$(cd "$(dirname "$0")/.." && pwd)"
mode=""
if [ "${1:-}" = "--polaris" ]; then
  mode="--polaris"
  out="$engine/target/fixtures-polaris"
  # Credentials stay in the environment of the Java process only.
  set -a; . "${NOVA_ENGINE_TEST_STACK_ENV:-$engine/test-stack/.env}"; set +a
else
  out="${1:-$engine/target/fixtures}"
fi
tools="$engine/.tools"
mvn_version=3.9.11
mvn="$tools/apache-maven-$mvn_version/bin/mvn"
# Maven Central rate-limits shared CI addresses (HTTP 429), so downloads retry
# with backoff and try the Apache archive before Central. The checksum comes
# from the Apache archive either way.
fetch() { curl -sSfL --retry 5 --retry-all-errors --retry-delay 10 "$@"; }
if [ ! -x "$mvn" ]; then
  mkdir -p "$tools"
  rel="org/apache/maven/apache-maven/$mvn_version/apache-maven-$mvn_version-bin.tar.gz"
  archive="https://archive.apache.org/dist/maven/maven-3/$mvn_version/binaries/apache-maven-$mvn_version-bin.tar.gz"
  fetch -o "$tools/mvn.tgz" "$archive" || fetch -o "$tools/mvn.tgz" "https://repo1.maven.org/maven2/$rel"
  expected="$(fetch "$archive.sha512" | awk '{print $1}')"
  echo "$expected  $tools/mvn.tgz" | shasum -a 512 -c - >/dev/null
  tar -C "$tools" -xzf "$tools/mvn.tgz"
fi
# NOVA_MAVEN_MIRROR (optional) replaces Maven Central for the Iceberg jars,
# for example Google's mirror of Central in CI.
settings=()
if [ -n "${NOVA_MAVEN_MIRROR:-}" ]; then
  cat >"$tools/settings.xml" <<XML
<settings><mirrors><mirror><id>nova-central-mirror</id><mirrorOf>central</mirrorOf>
<url>$NOVA_MAVEN_MIRROR</url></mirror></mirrors></settings>
XML
  settings=(-s "$tools/settings.xml")
fi
proj="$engine/fixtures/iceberg-java"
# Retry transient repository errors, including 429 and 503, with backoff.
(cd "$proj" && "$mvn" -q -B ${settings[@]+"${settings[@]}"} -Dmaven.repo.local="$tools/m2" \
  -Daether.connector.http.retryHandler.count=5 \
  -Daether.connector.http.retryHandler.serviceUnavailable=429,503 \
  dependency:build-classpath -Dmdep.outputFile=cp.txt)
classes="$engine/target/fixtures-classes"
mkdir -p "$classes"
javac -d "$classes" -cp "$(cat "$proj/cp.txt")" "$proj"/src/main/java/nova/fixtures/*.java
rm -rf "$out"
java -cp "$classes:$(cat "$proj/cp.txt")" nova.fixtures.FixtureGen "$out" $mode
echo "fixtures written to $out"
