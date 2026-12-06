#!/bin/sh
# Runs inside minio-init: the lake bucket, Polaris's storage user and the
# gateway's stage vendor. Polaris uses its user for metadata files and for
# STS AssumeRole; every vended credential is that user narrowed by a
# per-table session policy.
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
# The gateway's stage vendor, when its key is set: its own permissions
# cover only the internal stages folder of the lake root
# (s3://$LAKE_BUCKET/warehouse), and reading the approved external stage
# location s3://$LAKE_BUCKET/landing/ (a producer's files, outside the lake
# root). Every key it issues through STS AssumeRole
# is further narrowed by a session policy to one stage's folder and the
# access the statement was authorized for. A deployment without the key
# (an .env from before stages) serves no stage files.
if [ -n "${LAKESPACE_STAGE_VENDOR_ACCESS_KEY:-}" ] && [ -n "${LAKESPACE_STAGE_VENDOR_SECRET_KEY:-}" ]; then
  cat > /tmp/stage-vendor.json <<P
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":["arn:aws:s3:::$LAKE_BUCKET/warehouse/_stages/*"]},
 {"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::$LAKE_BUCKET/landing/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$LAKE_BUCKET"],"Condition":{"StringLike":{"s3:prefix":["warehouse/_stages/*","landing/*"]}}}]}
P
  mc admin policy create local lakespace-stage-vendor /tmp/stage-vendor.json >/dev/null
  mc admin user add local "$LAKESPACE_STAGE_VENDOR_ACCESS_KEY" "$LAKESPACE_STAGE_VENDOR_SECRET_KEY" >/dev/null
  mc admin policy attach local lakespace-stage-vendor --user "$LAKESPACE_STAGE_VENDOR_ACCESS_KEY" >/dev/null 2>&1 || true
  echo "minio-init: stage vendor ready"
fi
echo "minio-init: lake bucket and Polaris storage user ready"
