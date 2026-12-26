#!/usr/bin/env bash
# scripts/release-files.sh: the files of a GitHub release.
#
# Author: 0xWulf
# Description: release.yml uses it to publish. ci.yml runs the same steps on every pull request
#   against the images of the last release, so a tag never runs them for the first time.
# Usage:
#   release-files.sh notes <version> <app digest> <db digest>         prints the release notes
#   release-files.sh sbom  <version> <app digest> <db digest> <dir>   writes 4 SPDX files and SHA256SUMS
# Modified: 2026-12-27
set -euo pipefail

mode="${1:?notes or sbom}" version="${2:?version}" app_digest="${3:?app digest}" db_digest="${4:?db digest}"

case "$mode" in
notes)
  # Prefix match: the heading is "## [X.Y.Z] - YYYY-MM-DD"; the section must not be empty.
  notes=$(awk -v ver="$version" '
    index($0, "## [" ver "]") == 1 { in_section = 1; next }
    in_section && /^## \[/ { in_section = 0 }
    in_section { print }
  ' CHANGELOG.md)
  if [ -z "$(printf '%s' "$notes" | tr -d '[:space:]')" ]; then
    echo "::error::CHANGELOG.md has no non-empty section for $version" >&2
    exit 1
  fi
  cat <<NOTES
$notes

---

## Container images (linux/amd64, linux/arm64)

- \`0xwulf/sql-scratchpad:$version\` — \`$app_digest\`
- \`0xwulf/sql-scratchpad-db:$version\` — \`$db_digest\`

Both images passed a Trivy gate (no fixable CRITICAL/HIGH) before the push and carry a GitHub artifact attestation:

\`\`\`
gh attestation verify oci://index.docker.io/0xwulf/sql-scratchpad@$app_digest --repo hexawulf/sql-scratchpad --signer-workflow hexawulf/sql-scratchpad/.github/workflows/release.yml --source-ref refs/tags/v$version
gh attestation verify oci://index.docker.io/0xwulf/sql-scratchpad-db@$db_digest --repo hexawulf/sql-scratchpad --signer-workflow hexawulf/sql-scratchpad/.github/workflows/release.yml --source-ref refs/tags/v$version
sha256sum -c SHA256SUMS
\`\`\`
NOTES
  ;;
sbom)
  mkdir -p "${5:?output directory}"
  cd "$5"
  for img in sql-scratchpad sql-scratchpad-db; do
    if [ "$img" = sql-scratchpad ]; then digest="$app_digest"; else digest="$db_digest"; fi
    for arch in amd64 arm64; do
      file="${img}-${version}-linux-${arch}.spdx.json"
      docker buildx imagetools inspect "0xwulf/${img}@${digest}" --format '{{json .SBOM}}' |
        jq --arg p "linux/${arch}" '.[$p].SPDX' >"$file"
      jq -e '.SPDXID == "SPDXRef-DOCUMENT"' "$file" >/dev/null
    done
  done
  sha256sum ./*.spdx.json >SHA256SUMS
  cat SHA256SUMS
  ;;
*)
  echo "unknown mode: $mode" >&2
  exit 2
  ;;
esac
