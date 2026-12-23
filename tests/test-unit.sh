#!/bin/bash
set -e

echo "--- Running Unit Tests (JS Mocks) ---"
cd proxy
npm install
npm test
cd ..

echo "--- Checking Entrypoint Password Precedence ---"
AUTH_HEADER=$(bash -c 'source <(sed -n "/^check_opencode_ready()/,/^}/p" entrypoint.sh); curl() { cat >&3; }; OPENCODE_SERVER_PASSWORD=server-password OPENCODE_PASSWORD=other-password check_opencode_ready 3>&1')
EXPECTED_HEADER="Authorization: Basic $(printf 'opencode:server-password' | base64 | tr -d '\n')"
if [[ "$AUTH_HEADER" != "$EXPECTED_HEADER" ]]; then
    echo "Error: Entrypoint did not prefer OPENCODE_SERVER_PASSWORD when both variables are set."
    echo "Expected: $EXPECTED_HEADER"
    echo "Received: $AUTH_HEADER"
    exit 1
fi
echo "--- Unit Tests Completed Successfully! ---"
