#!/usr/bin/env bash
set -euo pipefail

DOCKERHUB_USERNAME="shawon1fb"
IMAGE_NAME="ai-vision-mcp"
REGISTRY="docker.io"

# Read version from package.json
VERSION=$(node -p "require('./package.json').version")
FULL_IMAGE="${REGISTRY}/${DOCKERHUB_USERNAME}/${IMAGE_NAME}"

echo "Building ${FULL_IMAGE}:${VERSION} and ${FULL_IMAGE}:latest"
echo "Platform: linux/amd64"
echo ""

# Build
docker build \
  --platform linux/amd64 \
  -t "${FULL_IMAGE}:${VERSION}" \
  -t "${FULL_IMAGE}:latest" \
  .

echo ""
echo "Build complete. Pushing..."
echo ""

# Push versioned tag
docker push "${FULL_IMAGE}:${VERSION}"

# Push latest tag
docker push "${FULL_IMAGE}:latest"

echo ""
echo "Done. Published:"
echo "  ${FULL_IMAGE}:${VERSION}"
echo "  ${FULL_IMAGE}:latest"
