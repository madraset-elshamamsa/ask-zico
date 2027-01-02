#!/usr/bin/env bash
# Asks for one secret and stores it encrypted in AWS Parameter Store. Nothing is shown or saved on this computer.
#
#   ./secret.sh api DATABASE_URL
set -euo pipefail
export MSYS_NO_PATHCONV=1

part=${1:?api or worker} name=${2:?the name of the setting}
read -rsp "Value of $name for the $part: " value
echo
[ -n "$value" ] || { echo "Nothing was typed." >&2; exit 1; }
aws ssm put-parameter --region eu-central-1 --name "/eval-runner/$part/$name" --type SecureString --overwrite --value "$value" >/dev/null
echo "Stored."
