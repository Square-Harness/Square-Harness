#!/usr/bin/env bash
# Put the tested files in a draft release. Running it again finishes an interrupted upload.
# It refuses a published release and never replaces a file that differs.
set -euo pipefail
version="$1" commit="$2" files="$3" notes="$4"
tag="desktop-v$version"
repo="${GITHUB_REPOSITORY:?}"
fail() { echo "error: $1" >&2; exit 1; }

# Use the create response directly. A new draft may not appear in the list yet.
fields='[.id, .draft, .target_commitish, .tag_name, .prerelease] | @tsv'
preview=false
case "$version" in *-*) preview=true ;; esac
check_draft() {
  local draft target actual kind
  IFS=$'\t' read -r id draft target actual kind <<< "$1"
  [ -n "$id" ] && [ "$actual" = "$tag" ] || fail "Could not verify the draft of $tag."
  [ "$draft" = true ] || fail "$tag is published. Release a new version."
  [ "$target" = "$commit" ] || fail "The draft of $tag is for $target. Delete it to use $commit."
  [ "$kind" = "$preview" ] || fail "The draft of $tag has the wrong release channel."
}

found="$(gh api --paginate "repos/$repo/releases" --jq ".[] | select(.tag_name == \"$tag\") | $fields")"
if [ -z "$found" ]; then
  result="$(gh api --method POST "repos/$repo/releases" -f "tag_name=$tag" -f "target_commitish=$commit" \
    -f "name=Square Harness Desktop $version" -F draft=true -F "prerelease=$preview" \
    -f make_latest=false -F "body=@$notes" --jq "$fields")"
else
  [ "$(wc -l <<< "$found")" -eq 1 ] || fail "$tag has several drafts. Keep one."
  check_draft "$found"
  # A body-only edit can reset an unpublished tag to an untagged-* placeholder.
  result="$(gh api --method PATCH "repos/$repo/releases/$id" -f "tag_name=$tag" \
    -f "target_commitish=$commit" -F "body=@$notes" --jq "$fields")"
fi
check_draft "$result"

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
