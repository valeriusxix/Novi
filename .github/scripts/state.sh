#!/usr/bin/env bash
# Keeps the testnet state (.market/testnet.json) between workflow runs. It holds secret keys, and
# an artifact can be downloaded by everyone who can read the repository, so it is stored encrypted
# with the repository secret MARKET_STATE_KEY.
#
#   state.sh check-key             stop with instructions if MARKET_STATE_KEY is missing or too short
#   state.sh restore FILE          write the newest saved state to FILE; makes no file if there is none
#   state.sh encrypt FILE OUT      encrypt FILE, and check that it can be read back
#   state.sh delete-unencrypted    delete the copies that runs before this script stored unencrypted
#
# An unencrypted copy from before is still read, once: the run that reads it stores an encrypted one
# and deletes it. Needs GH_TOKEN and GITHUB_REPOSITORY (delete-unencrypted: with actions: write).
set -euo pipefail

encrypted=market-testnet-state-encrypted
unencrypted=market-testnet-state
here=$(cd "$(dirname "$0")" && pwd)
umask 077
# GitHub empties RUNNER_TEMP when the job ends, so nothing here needs to clean up.
work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/market-state.XXXXXX")
export GNUPGHOME=$work/gnupg
mkdir "$GNUPGHOME"
trap 'gpgconf --kill all 2>/dev/null || true' EXIT

stop() {
  echo "::error::$*" >&2
  exit 1
}

check_key() {
  if [ "${#MARKET_STATE_KEY}" -lt 20 ]; then
    stop "Add a repository secret named MARKET_STATE_KEY first (Settings > Secrets and variables > Actions > New repository secret). It protects the saved testnet keys. Use a random text of at least 20 characters, such as what 'openssl rand -base64 32' prints, and keep a copy."
  fi
}

# The key goes in through a pipe, so it does not show up in the list of processes.
crypt() {
  gpg --batch --yes --quiet --no-symkey-cache --pinentry-mode loopback --passphrase-fd 3 \
    --s2k-digest-algo SHA512 --s2k-count 65011712 "$@" 3<<<"$MARKET_STATE_KEY" 2> "$work/gpg.log"
}

# Download artifact $1 and unpack it into $work/saved.
download() {
  gh api "repos/${GITHUB_REPOSITORY:?}/actions/artifacts/$1/zip" > "$work/artifact.zip"
  mkdir "$work/saved"
  unzip -q "$work/artifact.zip" -d "$work/saved"
}

command=${1:?}
MARKET_STATE_KEY=${MARKET_STATE_KEY:-}
case "$command" in
  check-key)
    check_key
    ;;
  restore)
    file=${2:?}
    check_key
    id=$("$here/trusted-artifact.sh" "$encrypted")
    if [ -n "$id" ]; then
      download "$id"
      crypt --output "$work/state.json" --decrypt "$work/saved/testnet.json.gpg" ||
        stop "The saved testnet state cannot be read with this MARKET_STATE_KEY. Put the earlier value of the secret back, or start Testnet run with 'Start over with new keys' ticked."
    else
      id=$("$here/trusted-artifact.sh" "$unencrypted")
      if [ -z "$id" ]; then
        echo "No saved testnet state."
        exit 0
      fi
      download "$id"
      mv "$work/saved/testnet.json" "$work/state.json"
    fi
    chmod 600 "$work/state.json" # unzip gives it the permissions it had in the zip
    # Should a key ever end up in a log, GitHub shows *** instead.
    if [ "${GITHUB_ACTIONS:-}" = true ]; then
      grep -oE 'S[A-Z2-7]{55}' "$work/state.json" | sort -u | sed 's/^/::add-mask::/' || true
    fi
    mkdir -p "$(dirname "$file")"
    mv "$work/state.json" "$file"
    echo "Restored the testnet state from artifact $id."
    ;;
  encrypt)
    file=${2:?} out=${3:?}
    check_key
    crypt --output "$out" --symmetric --cipher-algo AES256 "$file" || stop "gpg could not encrypt the testnet state: $(cat "$work/gpg.log")"
    crypt --decrypt "$out" | cmp -s - "$file" || stop "The encrypted testnet state does not read back the same."
    echo "Encrypted the testnet state."
    ;;
  delete-unencrypted)
    gh api "repos/${GITHUB_REPOSITORY:?}/actions/artifacts?name=$unencrypted&per_page=100" --jq '.artifacts[] | select(.expired | not) | .id' > "$work/ids"
    while read -r id; do
      gh api -X DELETE "repos/$GITHUB_REPOSITORY/actions/artifacts/$id" < /dev/null
      echo "Deleted artifact $id, an unencrypted copy of the testnet state."
    done < "$work/ids"
    ;;
  *)
    stop "unknown command: $command"
    ;;
esac
