# Sourced by the fixture scripts: Maven in engine/.tools, downloaded on first
# use, and `classpath DIR`, which resolves DIR/pom.xml's jars into
# engine/.tools/m2 and writes their classpath to DIR/cp.txt. Needs $engine.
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
# LAKESPACE_MAVEN_MIRROR (optional) replaces Maven Central for the fixture jars,
# for example Google's mirror of Central in CI.
settings=()
if [ -n "${LAKESPACE_MAVEN_MIRROR:-}" ]; then
  cat >"$tools/settings.xml" <<XML
<settings><mirrors><mirror><id>lakespace-central-mirror</id><mirrorOf>central</mirrorOf>
<url>$LAKESPACE_MAVEN_MIRROR</url></mirror></mirrors></settings>
XML
  settings=(-s "$tools/settings.xml")
fi
# Retry transient repository errors, including 429 and 503, with backoff.
classpath() {
  (cd "$1" && "$mvn" -q -B ${settings[@]+"${settings[@]}"} -Dmaven.repo.local="$tools/m2" \
    -Daether.connector.http.retryHandler.count=5 \
    -Daether.connector.http.retryHandler.serviceUnavailable=429,503 \
    dependency:build-classpath -Dmdep.outputFile=cp.txt)
}
