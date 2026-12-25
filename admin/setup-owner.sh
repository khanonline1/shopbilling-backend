#!/bin/sh
# Creates the first owner on Linux or in the container. The password is read
# without showing it and is never placed on a command line.
set -eu
cd "$(dirname "$0")"
printf 'Owner email: '; read -r OWNER_EMAIL
printf 'Owner name: '; read -r OWNER_NAME
printf 'Password (14+ characters): '; stty -echo; read -r OWNER_PASSWORD; stty echo; printf '\n'
export OWNER_EMAIL OWNER_NAME OWNER_PASSWORD
node -e 'const e=process.env;process.stdout.write(JSON.stringify({email:e.OWNER_EMAIL,name:e.OWNER_NAME,password:e.OWNER_PASSWORD}))' | env -u OWNER_PASSWORD node init-owner.mjs
