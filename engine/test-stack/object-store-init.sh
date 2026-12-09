#!/bin/sh
# Creates the test bucket and one user per role. Runs inside object-store-init
# with the `rc` client that the object store image carries.
set -eu
export RC_CONFIG_DIR="$(mktemp -d)"
rc alias set local http://object-store:9000 "$LAKESPACE_OBJECT_STORE_ROOT_USER" "$LAKESPACE_OBJECT_STORE_ROOT_PASSWORD" >/dev/null
rc bucket create "local/$LAKESPACE_TEST_BUCKET" --ignore-existing >/dev/null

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
rc admin policy create local/ lakespace-test-rw /tmp/rw.json >/dev/null
rc admin policy create local/ lakespace-test-ro /tmp/ro.json >/dev/null

add_user() { # access secret policy
  rc admin user add local/ "$1" "$2" >/dev/null
  rc admin policy attach local/ "$3" --user "$1" >/dev/null
}
add_user "$POLARIS_S3_ACCESS_KEY" "$POLARIS_S3_SECRET_KEY" lakespace-test-rw
add_user "$WRITER_S3_ACCESS_KEY" "$WRITER_S3_SECRET_KEY" lakespace-test-rw
add_user "$EXECUTOR_S3_ACCESS_KEY" "$EXECUTOR_S3_SECRET_KEY" lakespace-test-ro
echo "object-store-init: bucket and users ready"
