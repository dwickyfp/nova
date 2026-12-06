#!/usr/bin/env bash
# Ranger's decisions for the policy equivalence check (ADR-003 D1.7): runs
# Ranger's policy engine (ranger-plugins-common, the pinned StarRocks FE's
# version) in a JVM on a LakeSpace Ranger snapshot. No Ranger admin, no StarRocks,
# no containers. Needs a JDK 17+; downloads Maven, the Ranger jars and the
# pinned StarRocks service definition into engine/.tools on first use.
#
# Usage: engine/fixtures/ranger-oracle.sh INPUT OUTPUT
#        (formats: fixtures/ranger-java/src/main/java/lakespace/fixtures/RangerOracle.java)
set -euo pipefail
[ $# -eq 2 ] || { echo "usage: $0 INPUT OUTPUT" >&2; exit 2; }
engine="$(cd "$(dirname "$0")/.." && pwd)"
. "$engine/fixtures/maven.sh"
# The service definition docker/ranger/bootstrap.Dockerfile loads into Ranger.
commit=4a9848edf03f5c936dac664b2d52527f48e72eb0
sha256=0266f53186c2353d4a93eec0da9ca59e42a08f2d85885702697b693d85fbb097
servicedef="$tools/ranger-servicedef-starrocks-$commit.json"
if [ ! -f "$servicedef" ]; then
  fetch -o "$servicedef.part" \
    "https://raw.githubusercontent.com/StarRocks/starrocks/$commit/conf/ranger/ranger-servicedef-starrocks.json"
  echo "$sha256  $servicedef.part" | shasum -a 256 -c - >/dev/null
  mv "$servicedef.part" "$servicedef"
fi
proj="$engine/fixtures/ranger-java"
classpath "$proj"
classes="$engine/target/ranger-oracle-classes"
mkdir -p "$classes"
javac -d "$classes" -cp "$(cat "$proj/cp.txt")" "$proj"/src/main/java/lakespace/fixtures/*.java
java -cp "$classes:$(cat "$proj/cp.txt")" lakespace.fixtures.RangerOracle "$servicedef" "$1" "$2"
