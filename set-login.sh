#!/usr/bin/env bash
# Run on the VPS: sets the staff login for the public stock site (nginx basic auth).
#   bash set-login.sh [username]      (default username: sunaar)
# Asks for the password twice; it is stored only as a hash in /etc/nginx/.htpasswd-stock.
set -e
USER_NAME="${1:-sunaar}"
FILE=/etc/nginx/.htpasswd-stock
echo "Stock site login - username: $USER_NAME"
HASH="$(openssl passwd -apr1)"
touch "$FILE"
grep -v "^${USER_NAME}:" "$FILE" > "$FILE.tmp" || true
echo "${USER_NAME}:${HASH}" >> "$FILE.tmp"
mv "$FILE.tmp" "$FILE"
chown root:nginx "$FILE" 2>/dev/null || true
chmod 640 "$FILE"
echo "Saved login for '$USER_NAME' in $FILE"
