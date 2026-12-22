#!/bin/sh
#
# Cargo runner: signs the app before launching it. Wired up in .cargo/config.toml,
# so `cargo run` and `tauri dev` both go through here. Release builds are signed
# with the same certificate by Tauri; see signingIdentity in tauri.conf.json.
#
# The keychain ties each saved sign-in to the app that wrote it. For an app
# signed with a certificate from Apple, that means the developer's team, which
# is the same for every build. For an ad-hoc or self-signed app there is no team,
# so it means the hash of that exact build: every rebuild asks for the login
# password again, and "Always Allow" only covers the build that asked.
#
# So this needs an Apple Development certificate. A free one comes from Xcode >
# Settings > Accounts > Manage Certificates. If the Mac has several, set
# GLACIER_SIGNING_IDENTITY to the hash of one from
# `security find-identity -v -p codesigning`.

set -e

bin="$1"
shift

NAME="${GLACIER_SIGNING_IDENTITY:-Apple Development}"

# Test binaries go through the runner too, and signing those buys nothing.
case "$(basename "$bin")" in
who-dis)
    if [ "$(uname)" = "Darwin" ]; then
        # Not fatal: the app still runs, it just prompts.
        if ! codesign --force --sign "$NAME" \
            --identifier com.zolomohan.who-dis "$bin"; then
            echo "note: could not sign with \"$NAME\", so the keychain will ask for" >&2
            echo "      your password after every rebuild. See scripts/sign-and-run.sh." >&2
        fi
    fi
    ;;
esac

exec "$bin" "$@"
