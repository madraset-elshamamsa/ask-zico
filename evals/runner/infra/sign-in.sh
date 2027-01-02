#!/usr/bin/env bash
# Signs in to AWS in the browser, and keeps the sign-in only if it is the account you named.
#
#   ./sign-in.sh 123456789012 eu-central-1
set -euo pipefail
cd "$(dirname "$0")"
. ./aws-env.sh

expected=${1:?the 12 digits of your account} region=${2:?the region of your account}
aws configure set region "$region"
aws login
account=$(aws_value sts get-caller-identity --query Account --output text)
if [ "$account" != "$expected" ]; then
  aws logout
  echo "That was account $account, not $expected. Sign out of it in the browser and try again." >&2
  exit 1
fi
echo "Signed in to $account in $region."
