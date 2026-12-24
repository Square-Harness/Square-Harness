#!/usr/bin/env bash
# Put the tested files in a draft release. Running it again finishes an interrupted upload.
# It refuses a published release and never replaces a file that differs.
set -euo pipefail
version="$1" commit="$2" files="$3" notes="$4"
tag="desktop-v$version"
repo="${GITHUB_REPOSITORY:?}"
fail() { echo "error: $1" >&2; exit 1; }

find_release() {
  gh api --paginate "repos/$repo/releases" \
    --jq ".[] | select(.tag_name == \"$tag\") | [.id, .draft, .target_commitish] | @tsv"
}
found="$(find_release)"
if [ -z "$found" ]; then
  kind=()
  case "$version" in *-*) kind=(--prerelease) ;; esac
  # A Desktop release never becomes the repository's latest release.
  gh release create "$tag" --repo "$repo" --draft --latest=false ${kind[@]+"${kind[@]}"} \
    --target "$commit" --title "Square Harness Desktop $version" --notes ''
  found="$(find_release)"
fi
[ "$(wc -l <<< "$found")" -eq 1 ] || fail "$tag has several drafts. Keep one."
IFS=$'\t' read -r id draft target <<< "$found"
[ "$draft" = true ] || fail "$tag is published. Release a new version."
[ "$target" = "$commit" ] || fail "The draft of $tag is for $target. Delete it to use $commit."

# Written each time: it can name the checksums of the files.
gh api --method PATCH "repos/$repo/releases/$id" -F "body=@$notes" > /dev/null

list() { gh api --paginate "repos/$repo/releases/$id/assets" --jq '.[] | [.name, .state, .digest, .id] | @tsv'; }
# A connection cut during an upload leaves a file without content in the state "starter".
list | awk -F '\t' '$2 == "starter" { print $4 }' | while read -r asset; do
  gh api --method DELETE "repos/$repo/releases/assets/$asset"
done
present="$(list | cut -f1-3)"
for file in "$files"/*; do
  name="$(basename "$file")"
  digest="sha256:$(openssl dgst -sha256 -r "$file" | cut -d' ' -f1)"
  line="$(awk -F '\t' -v n="$name" '$1 == n' <<< "$present")"
  if [ -z "$line" ]; then
    gh release upload "$tag" "$file" --repo "$repo"
  elif [ "$line" != "$name"$'\t'"uploaded"$'\t'"$digest" ]; then
    fail "The draft has another $name. Delete the draft to start again."
  fi
done
# Compare what GitHub stored with what was tested.
expected="$(for file in "$files"/*; do
  printf '%s\tuploaded\tsha256:%s\n' "$(basename "$file")" "$(openssl dgst -sha256 -r "$file" | cut -d' ' -f1)"
done | LC_ALL=C sort)"
[ "$(list | cut -f1-3 | LC_ALL=C sort)" = "$expected" ] || fail "The draft does not hold exactly the tested files."
echo "The draft of $tag holds the tested files. Nothing is public yet."
