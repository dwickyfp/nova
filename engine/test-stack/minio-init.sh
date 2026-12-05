#!/bin/sh
# Creates the test bucket and one user per role. Runs inside minio-init.
set -eu
mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc mb --ignore-existing local/$LAKESPACE_TEST_BUCKET >/dev/null

cat > /tmp/rw.json <<P
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":["arn:aws:s3:::$LAKESPACE_TEST_BUCKET/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket","s3:GetBucketLocation","s3:ListBucketMultipartUploads"],"Resource":["arn:aws:s3:::$LAKESPACE_TEST_BUCKET"]}]}
P
cat > /tmp/ro.json <<P
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::$LAKESPACE_TEST_BUCKET/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket","s3:GetBucketLocation"],"Resource":["arn:aws:s3:::$LAKESPACE_TEST_BUCKET"]}]}
P
mc admin policy create local nova-test-rw /tmp/rw.json >/dev/null
mc admin policy create local nova-test-ro /tmp/ro.json >/dev/null

add_user() { # access secret policy
  mc admin user add local "$1" "$2" >/dev/null
  mc admin policy attach local "$3" --user "$1" >/dev/null 2>&1 || true
}
add_user "$POLARIS_S3_ACCESS_KEY" "$POLARIS_S3_SECRET_KEY" nova-test-rw
add_user "$WRITER_S3_ACCESS_KEY" "$WRITER_S3_SECRET_KEY" nova-test-rw
add_user "$EXECUTOR_S3_ACCESS_KEY" "$EXECUTOR_S3_SECRET_KEY" nova-test-ro
echo "minio-init: bucket and users ready"
