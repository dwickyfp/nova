"""``lakespace-scheduler`` — the singleton that decides which task graphs are due.

It computes cron/interval next-fire times, persists a task graph run in the
PostgreSQL control metadata, then pushes the job to a Redis Stream for the
workers. It never executes user SQL itself.
"""
