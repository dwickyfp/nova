#!/bin/sh
# Runs inside minio-init: the lake bucket and Polaris's storage user. Polaris
# uses this user for metadata files and for STS AssumeRole; every vended
# credential is that user narrowed by a per-table session policy.
set -eu
mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
mc mb --ignore-existing "local/$LAKE_BUCKET" >/dev/null
cat > /tmp/polaris.json <<P
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":["arn:aws:s3:::$LAKE_BUCKET/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket","s3:GetBucketLocation","s3:ListBucketMultipartUploads"],"Resource":["arn:aws:s3:::$LAKE_BUCKET"]}]}
P
mc admin policy create local nova-polaris /tmp/polaris.json >/dev/null
mc admin user add local "$POLARIS_S3_ACCESS_KEY" "$POLARIS_S3_SECRET_KEY" >/dev/null
mc admin policy attach local nova-polaris --user "$POLARIS_S3_ACCESS_KEY" >/dev/null 2>&1 || true
echo "minio-init: lake bucket and Polaris storage user ready"
