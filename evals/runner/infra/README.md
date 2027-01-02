# The eval runner on AWS

```
you ──HTTPS──> API (Lambda) ──> Postgres (Neon) <── worker (Lambda, every hour) ──> Ask Zico and Gemini
```

- **API:** the same FastAPI app. The [Lambda Web Adapter](https://github.com/aws/aws-lambda-web-adapter)
  turns Lambda's events into HTTP requests. The address is public, and every run route needs the token.
- **Worker:** starts every hour and stops when nothing is left to ask. It gives its open questions back
  30 seconds before the 15-minute limit, and the next start goes on with them. So a new run can wait up
  to an hour.
- **Database:** [Neon](https://neon.com), which is outside AWS's bill and sleeps when unused.
- **Secrets:** encrypted in Parameter Store. Each function can read only its own. They are not in
  Terraform, because its state file would hold them as plain text.
- **Cost:** it should stay close to zero. A [run of 80 questions](../../site-pages/run-2027-01-02.md)
  used 320 of the 400,000 GB-seconds that Lambda gives free each month, and the hourly start uses a few
  seconds. A budget alert is made before anything else.

The patterns can run here too if you store `GEMINI_API_KEY` for the worker. Their saved replies live
only as long as one Lambda instance, so a paused question may pay again for its calls.

## Deploy

You need an AWS account, an empty Neon database in Frankfurt, Docker, Terraform 1.11 or newer, and the
AWS CLI 2.32 or newer. On Windows, use Git Bash. Take Neon's **direct** address, not the pooled one.

`sign-in.sh` opens the browser and stores no lasting keys. The scripts use only that sign-in, also when
this computer has another AWS account set up. Some new accounts are
[tied to one region](https://docs.aws.amazon.com/accounts/latest/reference/project-regions.html). If
yours is, give that region instead of Frankfurt (`eu-central-1`).

```sh
./sign-in.sh 123456789012 eu-central-1     # your account number and region; lasts up to 12 hours

./secret.sh api DATABASE_URL
./secret.sh api EVAL_RUNNER_TOKEN          # a long random value of your own
./secret.sh worker DATABASE_URL
./secret.sh worker ASK_ZICO_URL
./secret.sh worker ASSISTANT_EVAL_TOKEN

ALERT_EMAIL=you@example.com ./deploy.sh    # shows each plan and asks before it changes anything
```

Run `deploy.sh` again after each new commit to update. To start and score a run, follow the
[main README](../README.md#run-it) with the `api_url` that `deploy.sh` prints at the end, without its last slash.

To remove everything, run this, then delete the secrets, the state bucket and the Neon project:

```sh
(. ./aws-env.sh && use_region && tf destroy -var "region=$region" -var image_tag=none -var alert_email=-)
```
