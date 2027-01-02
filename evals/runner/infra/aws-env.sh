# Loaded by the other scripts. They use only the "eval-runner" profile that sign-in.sh makes, never
# another AWS sign-in on this computer. Keys in the environment would win over a profile, so drop them.
export MSYS_NO_PATHCONV=1 # Git Bash on Windows would rewrite names that start with a slash
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_DEFAULT_PROFILE
export AWS_PROFILE=eval-runner AWS_PAGER=

# The AWS CLI on Windows ends its lines with \r\n.
aws_value() { aws "$@" | tr -d '\r'; }

use_region() {
  region=$(aws_value configure get region) || { echo "Run ./sign-in.sh first." >&2; exit 1; }
  export AWS_REGION=$region
}

# Older Terraform can't read a browser sign-in, so each command gets fresh short-lived keys.
tf() (
  keys=$(aws_value configure export-credentials --format env)
  eval "$keys"
  unset AWS_PROFILE
  terraform "$@"
)
