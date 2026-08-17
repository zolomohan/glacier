#!/usr/bin/env bash
#
# Creates the local code-signing identity this app is signed with, once.
#
# Why it exists: macOS grants keychain access to an *identity*, not to a file
# path. An ad-hoc signed binary — what cargo produces by default — has no
# identity beyond the hash of that exact build, so every rebuild looks like a
# different app and the "Always Allow" you clicked is silently void. Signing
# every build with one stable certificate is what makes the grant stick.
#
# The certificate is self-signed and never leaves this machine. It is enough for
# the keychain, and deliberately not enough to distribute the app: that needs a
# Developer ID from Apple.
#
# Run once:  ./scripts/setup-signing.sh
# Expect two macOS prompts for your login password — one to import the key, one
# to trust the certificate for code signing.

set -euo pipefail

NAME="${WHO_DIS_SIGNING_IDENTITY:-who-dis-dev}"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

if [ "$(uname)" != "Darwin" ]; then
    echo "This script is macOS-only; nothing to do." >&2
    exit 0
fi

if security find-identity -v -p codesigning | grep -q "\"$NAME\""; then
    echo "Signing identity \"$NAME\" already exists — nothing to do."
    exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# A throwaway passphrase: it only protects the PKCS#12 file for the few seconds
# between writing it and importing it, and both live in a temp dir we delete.
pass="$(openssl rand -hex 16)"

echo "Creating a self-signed code-signing certificate \"$NAME\"..."
openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
    -keyout "$work/key.pem" -out "$work/cert.pem" \
    -subj "/CN=$NAME" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=critical,codeSigning" 2>/dev/null

# macOS cannot read OpenSSL 3's default PKCS#12 algorithms — it fails the MAC
# check on import — so the bundle is written with the legacy set it understands.
openssl pkcs12 -export -out "$work/id.p12" \
    -inkey "$work/key.pem" -in "$work/cert.pem" \
    -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
    -passout "pass:$pass" 2>/dev/null

echo "Importing it into your login keychain (expect a password prompt)..."
security import "$work/id.p12" -k "$KEYCHAIN" -P "$pass" -T /usr/bin/codesign

# Without this, codesign holds the key but macOS asks permission every single
# time it signs — trading one prompt for another.
security set-key-partition-list \
    -S apple-tool:,apple:,codesign: -s -k "" "$KEYCHAIN" >/dev/null 2>&1 ||
    echo "  note: could not set the key partition list; if codesign prompts on
  every build, run: security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k <login-password> \"$KEYCHAIN\""

echo "Trusting it for code signing (expect a second password prompt)..."
# A self-signed certificate is not a valid signing identity until it is trusted:
# codesign answers "no identity found" without this.
security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$work/cert.pem"

if security find-identity -v -p codesigning | grep -q "\"$NAME\""; then
    echo
    echo "Done. \"$NAME\" is ready."
    echo "Every dev build is now signed with it automatically (see .cargo/config.toml)."
    echo
    echo "The keychain will ask once more on the next launch — the app has a new"
    echo "identity, so the old grant no longer applies. Click Always Allow that"
    echo "one time and it should stay quiet from then on."
else
    echo "Something went wrong: \"$NAME\" is not a valid signing identity yet." >&2
    exit 1
fi
