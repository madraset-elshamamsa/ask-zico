"""Starts the API and the worker on AWS Lambda. Nothing else in the service knows about AWS."""
import asyncio
import os

import boto3

from eval_runner import api, worker

# Time to put unfinished questions back before Lambda stops the function.
SPARE_SECONDS = 30


def load_settings():
    """Copy this function's secrets from Parameter Store to the environment, where the code expects them."""
    path = os.environ["SETTINGS_PATH"]
    pages = boto3.client("ssm").get_paginator("get_parameters_by_path").paginate(Path=path, WithDecryption=True)
    for page in pages:
        for parameter in page["Parameters"]:
            os.environ[parameter["Name"].rsplit("/", 1)[1]] = parameter["Value"]


def create_app():
    load_settings()
    return api.create_app()


def work(event, context):
    """Ask the questions that are ready. The schedule calls this, and a run that needs longer goes on at the next call."""
    worker.set_up_logging()
    load_settings()
    return {"finished": asyncio.run(worker.run_for(context.get_remaining_time_in_millis() / 1000 - SPARE_SECONDS))}
