#!/bin/sh
#
# Cargo runner: signs the app before launching it. Wired up in .cargo/config.toml,
# so `cargo run` and `tauri dev` both go through here.
#
# The keychain remembers which *identity* may read the refresh token. Cargo's
# default ad-hoc signature carries no identity, only the hash of that exact
# build, so without this every rebuild is a stranger to the keychain and the
# password prompt comes back. Signing here — with a fixed identifier, so the
# designated requirement doesn't move either — is what makes "Always Allow"
# outlive a rebuild.
#
# Missing certificate is not fatal: the app still runs, it just prompts. Run
# ./scripts/setup-signing.sh to create one.

set -e

bin="$1"
shift

NAME="${WHO_DIS_SIGNING_IDENTITY:-who-dis-dev}"

# Test binaries go through the runner too, and signing those buys nothing.
case "$(basename "$bin")" in
who-dis)
    if [ "$(uname)" = "Darwin" ]; then
        if ! codesign --force --sign "$NAME" \
            --identifier com.zolomohan.who-dis "$bin" 2>/dev/null; then
            echo "note: could not sign with \"$NAME\" — the keychain will keep" >&2
            echo "      prompting. Run ./scripts/setup-signing.sh to fix that." >&2
        fi
    fi
    ;;
esac

exec "$bin" "$@"
