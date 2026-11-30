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
if [ ! -x "$mvn" ]; then
  mkdir -p "$tools"
  url="https://repo1.maven.org/maven2/org/apache/maven/apache-maven/$mvn_version/apache-maven-$mvn_version-bin.tar.gz"
  curl -sSfL -o "$tools/mvn.tgz" "$url"
  expected="$(curl -sSfL "$url.sha512" | awk '{print $1}')"
  echo "$expected  $tools/mvn.tgz" | shasum -a 512 -c - >/dev/null
  tar -C "$tools" -xzf "$tools/mvn.tgz"
fi
proj="$engine/fixtures/iceberg-java"
(cd "$proj" && "$mvn" -q -B -Dmaven.repo.local="$tools/m2" dependency:build-classpath -Dmdep.outputFile=cp.txt)
classes="$engine/target/fixtures-classes"
mkdir -p "$classes"
javac -d "$classes" -cp "$(cat "$proj/cp.txt")" "$proj"/src/main/java/nova/fixtures/*.java
rm -rf "$out"
java -cp "$classes:$(cat "$proj/cp.txt")" nova.fixtures.FixtureGen "$out" $mode
echo "fixtures written to $out"
