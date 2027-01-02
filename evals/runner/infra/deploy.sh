#!/usr/bin/env bash
# Builds the images from the current commit and updates AWS. Safe to run again.
#
#   ALERT_EMAIL=you@example.com ./deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1 # Git Bash on Windows would rewrite names that start with a slash

: "${ALERT_EMAIL:?Set ALERT_EMAIL first.}"
region=eu-central-1
export AWS_REGION=$region TF_VAR_region=$region TF_VAR_alert_email=$ALERT_EMAIL

if [ -n "$(git status --porcelain -- .. ../../patterns ../../site-pages)" ]; then
  echo "Commit your changes first: the images are named after the commit." >&2
  exit 1
fi
tag=$(git rev-parse --short=12 HEAD)
account=$(aws sts get-caller-identity --query Account --output text)
bucket=eval-runner-state-$account

if ! aws s3api head-bucket --bucket "$bucket" 2>/dev/null; then
  aws s3api create-bucket --bucket "$bucket" --create-bucket-configuration "LocationConstraint=$region" >/dev/null
  aws s3api put-bucket-versioning --bucket "$bucket" --versioning-configuration Status=Enabled
fi
terraform init -input=false -backend-config="bucket=$bucket" -backend-config="region=$region"

# The budget alert comes first, and the functions need images that exist.
terraform apply -target=aws_budgets_budget.monthly -target=aws_ecr_repository.images

for part in api worker; do
  for name in DATABASE_URL $([ $part = api ] && echo EVAL_RUNNER_TOKEN || echo ASK_ZICO_URL ASSISTANT_EVAL_TOKEN); do
    if ! aws ssm get-parameter --name "/eval-runner/$part/$name" --query Parameter.Name --output text >/dev/null 2>&1; then
      echo "The secret /eval-runner/$part/$name is missing. Run ./secret.sh $part $name" >&2
      exit 1
    fi
  done
done

repository=$(terraform output -raw repository_url)
aws ecr get-login-password | docker login --username AWS --password-stdin "${repository%%/*}"
for part in api worker; do
  if ! aws ecr describe-images --repository-name eval-runner --image-ids "imageTag=$part-$tag" >/dev/null 2>&1; then
    # Lambda does not accept the extra attestation that Docker adds by default.
    docker build --platform linux/amd64 --provenance=false -f ../Dockerfile --target "aws-$part" -t "$repository:$part-$tag" ../..
    docker push "$repository:$part-$tag"
  fi
done

terraform apply -var "image_tag=$tag"
