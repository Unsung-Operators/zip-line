#!/usr/bin/env bash
# Upload a built web app (apps/web/dist) to the stack's web bucket with cache headers and
# invalidate CloudFront: hashed assets/ are immutable for a year, everything else no-cache.
set -euo pipefail
STACK="${1:?stack name}"; DIST="${2:?dist dir}"
out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?starts_with(OutputKey, '$1')].OutputValue | [0]" --output text; }
BUCKET=$(out WebWebBucket); DIST_ID=$(out WebWebDistributionId)
[ "$BUCKET" != "None" ] || { echo "stack $STACK has no web bucket (ZIPLINE_WEB_HOSTING=s3?)" >&2; exit 1; }
aws s3 sync "$DIST/assets" "s3://$BUCKET/assets" --cache-control "public, max-age=31536000, immutable"
aws s3 sync "$DIST" "s3://$BUCKET" --exclude "assets/*" --delete --cache-control "no-cache"
aws s3 sync "$DIST/assets" "s3://$BUCKET/assets" --delete --cache-control "public, max-age=31536000, immutable"
aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths "/*" >/dev/null
echo "published $DIST to s3://$BUCKET"
