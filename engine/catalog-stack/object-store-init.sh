#!/bin/sh
# Runs inside object-store-init (the `rc` client of the object store image):
# the lake bucket, Polaris's storage user and the
# gateway's stage vendor. Polaris uses its user for metadata files and for
# STS AssumeRole; every vended credential is that user narrowed by a
# per-table session policy.
set -eu
export RC_CONFIG_DIR="$(mktemp -d)"
rc alias set local http://object-store:9000 "$LAKESPACE_OBJECT_STORE_ROOT_USER" "$LAKESPACE_OBJECT_STORE_ROOT_PASSWORD" >/dev/null
rc bucket create "local/$LAKE_BUCKET" --ignore-existing >/dev/null
cat > /tmp/polaris.json <<P
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":["arn:aws:s3:::$LAKE_BUCKET/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket","s3:GetBucketLocation","s3:ListBucketMultipartUploads"],"Resource":["arn:aws:s3:::$LAKE_BUCKET"]}]}
P
rc admin policy create local/ lakespace-polaris /tmp/polaris.json >/dev/null
rc admin user add local/ "$POLARIS_S3_ACCESS_KEY" "$POLARIS_S3_SECRET_KEY" >/dev/null
rc admin policy attach local/ lakespace-polaris --user "$POLARIS_S3_ACCESS_KEY" >/dev/null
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
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":["arn:aws:s3:::$LAKE_BUCKET/warehouse/_stages/*","arn:aws:s3:::$LAKE_BUCKET/databases/*/_stages/*"]},
 {"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::$LAKE_BUCKET/landing/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$LAKE_BUCKET"],"Condition":{"StringLike":{"s3:prefix":["warehouse/_stages/*","databases/*/_stages/*","landing/*"]}}}]}
P
  rc admin policy create local/ lakespace-stage-vendor /tmp/stage-vendor.json >/dev/null
  rc admin user add local/ "$LAKESPACE_STAGE_VENDOR_ACCESS_KEY" "$LAKESPACE_STAGE_VENDOR_SECRET_KEY" >/dev/null
  rc admin policy attach local/ lakespace-stage-vendor --user "$LAKESPACE_STAGE_VENDOR_ACCESS_KEY" >/dev/null
  echo "object-store-init: stage vendor ready"
fi
echo "object-store-init: lake bucket and Polaris storage user ready"
