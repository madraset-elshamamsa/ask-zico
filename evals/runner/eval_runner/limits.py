"""Daily and per-minute limits of the services we call, counted in Postgres so that all workers share them."""
import asyncio
import dataclasses


@dataclasses.dataclass(frozen=True)
class Limit:
    service: str
    per_day: int
    per_minute: int
    day_starts_in: str  # the time zone whose midnight resets the daily limit


class LimitSpent(Exception):
    def __init__(self, service, until):
        super().__init__(f"today's limit for {service} is used up")
        self.until = until


class Limits:
    def __init__(self, pool, limits):
        self.pool, self.limits = pool, {limit.service: limit for limit in limits}

    async def wait_for_turn(self, service):
        """Count one call, then wait until it may be made. Raises LimitSpent if the day has no calls left.

        Calls are spread evenly over the minute. The count goes up before the call, so a worker that
        dies can only leave it too high, never too low.
        """
        limit = self.limits[service]
        seconds = None
        if limit.per_day > 0:
            seconds = await self.pool.fetchval(
                """INSERT INTO call_limits AS old (service, day, used, next_call_at)
                   VALUES ($1, (now() AT TIME ZONE $2)::date, 1, now() + make_interval(secs => $4))
                   ON CONFLICT (service) DO UPDATE SET
                       day = excluded.day,
                       used = CASE WHEN old.day = excluded.day THEN old.used + 1 ELSE 1 END,
                       next_call_at = greatest(old.next_call_at, now()) + make_interval(secs => $4)
                   WHERE old.day <> excluded.day OR old.used < $3
                   RETURNING extract(epoch FROM next_call_at - now())::float8 - $4""",
                service, limit.day_starts_in, limit.per_day, 60 / limit.per_minute)
        if seconds is None:
            raise await self.spent(service)
        await asyncio.sleep(max(0.0, seconds))

    async def mark_spent(self, service):
        """The service itself says its day is over, for example because something else used it too."""
        limit = self.limits[service]
        await self.pool.execute(
            """INSERT INTO call_limits (service, day, used, next_call_at) VALUES ($1, (now() AT TIME ZONE $2)::date, $3, now())
               ON CONFLICT (service) DO UPDATE SET day = excluded.day, used = excluded.used""",
            service, limit.day_starts_in, limit.per_day)
        return await self.spent(service)

    async def spent(self, service):
        until = await self.pool.fetchval(
            "SELECT (date_trunc('day', now() AT TIME ZONE $1) + interval '1 day') AT TIME ZONE $1 + interval '1 minute'", self.limits[service].day_starts_in)
        return LimitSpent(service, until)
