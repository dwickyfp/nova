"""The caller's notifications (LakeSpace S1 and the phone bell, P1).

The feed is read, not stored: each item comes from a governed record the
caller can already read, in one read-only metadata transaction as the caller.

* ``task``: a task graph run that failed in the last 7 days and ran as one of
  the caller's roles ("runs as FINANCE").
* ``share``: a workspace shared with the caller as a person, or their access
  changed, by someone else in the last 30 days. Row security on workspace
  events already limits these to workspaces the caller belongs to.
  An agent another person transferred to the caller in the last 30 days is a
  ``share`` too (source Agent): the caller now owns it, so its row is theirs.

* ``health``: a monitor alert the caller owns, raised in the last 7 days and
  still open. Row security on alerts admits only the owner's rows in the
  active role.
* ``access``: one of the caller's roles granted or revoked by someone else in
  the last 30 days, from the security audit (0092 lets a person read the
  role-membership events that name them).
* ``astro``: a Studio run the caller started, in one of their roles, that
  failed or stopped in the last 7 days, or finished after running a minute or
  longer (a quick answer the caller watched is not news).
* ``mention``: a dashboard comment by someone else in the last 30 days that
  mentions the caller as ``@name``. Row security on comments admits only
  dashboards the caller may view in the active role.
* ``autopilot``: an Autopilot suggestion an ACCOUNTADMIN sent to the caller
  in the last 30 days, because it changes a query the caller runs (0138).
  Row security on sends admits only rows naming the caller as recipient (an
  ACCOUNTADMIN reads every send, so the query names the caller too).

What the caller has read is one personal preference, ``notifications.read``:
the time up to which everything is read ("Mark all as read") and the ids read
one by one after it.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import UTC, datetime
from typing import Any

from app.common.preference_store import read_value, write_values
from app.core.metadata_scope import actor_for, metadata_transaction
from app.modules.query_autopilot.guidance import suggestion_title

from .schemas import MarkRead, NotificationItem, NotificationsResponse

log = logging.getLogger(__name__)

READ_KEY = "notifications.read"
LIMIT = 30
KEEP_IDS = 200

_TASKS = (
    "SELECT r.id, r.graph_id, r.execution_role, coalesce(r.finished_at, r.started_at) AS at, "
    "g.name AS graph_name, "
    "(SELECT t.name FROM lakespace_meta.config_task_runs tr "
    " JOIN lakespace_meta.config_tasks t ON t.id = tr.task_id "
    " WHERE tr.graph_run_id = r.id AND tr.state = 'failed' "
    " ORDER BY tr.started_at NULLS LAST LIMIT 1) AS failed_task "
    "FROM lakespace_meta.config_task_graph_runs r "
    "JOIN lakespace_meta.config_tasks g ON g.id = r.graph_id "
    "WHERE r.state = 'failed' AND r.execution_role = ANY(%s) "
    "AND coalesce(r.finished_at, r.started_at) > clock_timestamp() - interval '7 days' "
    "ORDER BY at DESC LIMIT %s"
)
_SHARES = (
    "SELECT e.id, e.namespace, e.event_type, e.actor, e.detail, e.created_at AS at, "
    "w.name AS workspace "
    "FROM lakespace_meta.config_workspace_events e "
    "LEFT JOIN lakespace_meta.config_workspaces w ON e.namespace = '~ws/' || w.id "
    "WHERE e.event_type IN ('shared', 'access') AND e.detail->>'kind' = 'user' "
    "AND e.detail->>'principal' = %s AND e.actor IS DISTINCT FROM %s "
    "AND e.created_at > clock_timestamp() - interval '30 days' "
    "ORDER BY e.created_at DESC LIMIT %s"
)

_AGENTS = (
    "SELECT agent_id, name, transferred_from, transferred_at AS at "
    "FROM lakespace_meta.config_agents "
    "WHERE owner_name = %s AND transferred_from IS DISTINCT FROM %s "
    "AND transferred_at > clock_timestamp() - interval '30 days' "
    "ORDER BY transferred_at DESC LIMIT %s"
)

_ALERTS = (
    "SELECT * FROM (SELECT DISTINCT ON (id) id, payload->>'title' AS title, "
    "payload->>'severity' AS severity, payload->>'status' AS status, "
    "min(created_at) OVER (PARTITION BY id) AS at "
    "FROM lakespace_meta.config_intelligence_news WHERE principal = %s "
    "ORDER BY id, revision DESC) alert "
    "WHERE status NOT IN ('resolved', 'dismissed') "
    "AND at > clock_timestamp() - interval '7 days' "
    "ORDER BY at DESC LIMIT %s"
)

_ACCESS = (
    "SELECT record_id, event_time AS at, action, user_name AS actor, "
    "split_part(object_name, ':', 1) AS role "
    "FROM lakespace_meta.audit_log "
    "WHERE event_type = 'security_admin' AND object_type = 'ROLE_MEMBERSHIP' "
    "AND action IN ('GRANT_ROLE', 'REVOKE_ROLE') AND status = 'SUCCESS' "
    "AND substr(object_name, strpos(object_name, ':') + 1) = %s "
    "AND user_name IS DISTINCT FROM %s "
    "AND event_time > clock_timestamp() - interval '30 days' "
    "ORDER BY event_time DESC LIMIT %s"
)

_RUNS = (
    "SELECT r.run_id, r.agent_id, r.thread_id, r.status, "
    "coalesce(r.updated_at, r.started_at) AS at, a.name AS agent, t.title AS thread "
    "FROM lakespace_meta.config_agent_runs r "
    "LEFT JOIN lakespace_meta.config_agents a ON a.agent_id = r.agent_id "
    "LEFT JOIN lakespace_meta.config_assistant_threads t ON t.thread_id = r.thread_id "
    "WHERE r.owner_name = %s AND r.role_name = ANY(%s) "
    "AND (r.status IN ('failed', 'interrupted') OR (r.status = 'completed' "
    "AND r.updated_at - r.started_at >= interval '1 minute')) "
    "AND coalesce(r.updated_at, r.started_at) > clock_timestamp() - interval '7 days' "
    "ORDER BY at DESC LIMIT %s"
)

_MENTIONS = (
    "SELECT c.comment_id, c.resource_id, c.author, c.created_at AS at, "
    "(SELECT v.definition->>'title' FROM lakespace_meta.viz_revisions v "
    " WHERE v.resource_id = c.resource_id ORDER BY v.revision DESC LIMIT 1) AS dashboard "
    "FROM lakespace_meta.viz_comments c "
    "WHERE c.deleted_at IS NULL AND c.author IS DISTINCT FROM %s AND c.body ~* %s "
    "AND c.created_at > clock_timestamp() - interval '30 days' "
    "ORDER BY c.created_at DESC LIMIT %s"
)

_AUTOPILOT = (
    "SELECT id, opportunity_id, kind, targets, sender, sent_at AS at "
    "FROM lakespace_meta.query_autopilot_handoffs "
    "WHERE recipient = %s AND sender IS DISTINCT FROM %s "
    "AND sent_at > clock_timestamp() - interval '30 days' "
    "ORDER BY sent_at DESC LIMIT %s"
)

_PERMISSION = {"edit": "You can edit.", "view": "You can view.", "owner": "You own it now."}


def _task_item(row: dict[str, Any]) -> NotificationItem:
    graph = row["graph_name"] or row["graph_id"]
    failed = row.get("failed_task")
    title = f"{graph} failed at {failed}" if failed and failed != graph else f"{graph} failed"
    role = row.get("execution_role")
    return NotificationItem(
        id=f"task:{row['id']}",
        kind="task",
        title=title,
        source="Task",
        detail=f"runs as {role}" if role else None,
        at=row["at"],
        target_id=row["graph_id"],
    )


def _share_item(row: dict[str, Any]) -> NotificationItem:
    detail = row.get("detail") or {}
    if isinstance(detail, str):
        detail = json.loads(detail)
    name = row.get("workspace") or "a workspace"
    verb = "shared" if row["event_type"] == "shared" else "changed your access to"
    title = f"{row['actor']} {verb} {name}" + (" with you" if row["event_type"] == "shared" else "")
    access = _PERMISSION.get(str(detail.get("permission", "")).lower())
    return NotificationItem(
        id=f"share:{row['id']}",
        kind="share",
        title=f"{title}." + (f" {access}" if access else ""),
        source="Workspace",
        at=row["at"],
        target_id=str(row["namespace"]).removeprefix("~ws/"),
    )


def _agent_item(row: dict[str, Any]) -> NotificationItem:
    return NotificationItem(
        id=f"agent:{row['agent_id']}:{row['at'].isoformat()}",
        kind="share",
        title=f"{row['transferred_from']} gave you the agent {row['name']}. You own it now.",
        source="Agent",
        at=row["at"],
        target_id=str(row["agent_id"]),
    )


def _alert_item(row: dict[str, Any]) -> NotificationItem:
    severity = str(row.get("severity") or "")
    return NotificationItem(
        id=f"health:{row['id']}",
        kind="health",
        title=row.get("title") or "A monitor raised an alert",
        source="Monitor alerts",
        detail="critical" if severity == "critical" else None,
        at=row["at"],
        target_id=str(row["id"]),
    )


def _access_item(row: dict[str, Any]) -> NotificationItem:
    granted = row["action"] == "GRANT_ROLE"
    actor, role = row["actor"], row["role"]
    title = f"{actor} granted you {role}" if granted else f"{actor} removed {role} from you"
    return NotificationItem(
        id=f"access:{row['record_id']}",
        kind="access",
        title=title,
        source="Access",
        detail="switch to it from the role menu" if granted else None,
        at=row["at"],
        target_id=role,
    )


def _run_item(row: dict[str, Any]) -> NotificationItem:
    who = row.get("agent") or "Astro"
    what = row.get("thread") or "your question"
    done = row["status"] == "completed"
    return NotificationItem(
        id=f"astro:{row['run_id']}",
        kind="astro",
        title=f"{who} finished {what}" if done else f"{who} could not finish {what}",
        source="Studio",
        detail=None if done else ("stopped" if row["status"] == "interrupted" else "failed"),
        at=row["at"],
        target_id=str(row["thread_id"]),
    )


def _mention_item(row: dict[str, Any]) -> NotificationItem:
    board = row.get("dashboard") or "a dashboard"
    return NotificationItem(
        id=f"mention:{row['comment_id']}",
        kind="mention",
        title=f"{row['author']} mentioned you on {board}",
        source="Dashboard",
        at=row["at"],
        target_id=str(row["resource_id"]),
    )


def _autopilot_item(row: dict[str, Any]) -> NotificationItem:
    return NotificationItem(
        id=f"autopilot:{row['id']}",
        kind="autopilot",
        title=f"{row['sender']} sent you a suggestion: "
        f"{suggestion_title(str(row['kind']), list(row.get('targets') or []))}",
        source="Autopilot",
        detail="it changes a query you run",
        at=row["at"],
        target_id=str(row["opportunity_id"]),
    )


def mention_pattern(principal: str) -> str:
    """``@name`` as a whole name, for a PostgreSQL regular expression.

    A full stop ends the name only when no name character follows it, so
    "thanks @bob." mentions bob and "@bob.lee" does not.
    """
    name = re.sub(r"([^A-Za-z0-9])", r"\\\1", principal)
    after = "[^[:alnum:]_.@-]"
    return f"(^|{after})@{name}($|{after}|\\.($|{after}))"


def _read_state(stored: str | None) -> tuple[datetime | None, set[str]]:
    if not stored:
        return None, set()
    try:
        data = json.loads(stored)
        through = datetime.fromisoformat(data["through"]) if data.get("through") else None
        return through, {str(item) for item in data.get("ids", [])}
    except (ValueError, TypeError, KeyError, AttributeError):
        return None, set()


def _roles(user: dict) -> list[str]:
    roles = [str(role) for role in user.get("roles") or []]
    active = user.get("active_role")
    if active and active not in roles:
        roles.append(str(active))
    return roles


async def feed(user: dict) -> NotificationsResponse:
    actor = actor_for(user)
    async with metadata_transaction(actor, read_only=True) as scope:
        tasks = await (await scope.connection.execute(_TASKS, (_roles(user), LIMIT))).fetchall()
        shares = await (
            await scope.connection.execute(_SHARES, (actor.principal, actor.principal, LIMIT))
        ).fetchall()
        agents = await (
            await scope.connection.execute(_AGENTS, (actor.principal, actor.principal, LIMIT))
        ).fetchall()
        alerts = await (
            await scope.connection.execute(_ALERTS, (actor.principal, LIMIT))
        ).fetchall()
        operational = []
        if actor.active_role == "OPS_ADMIN":
            from app.modules.monitoring.operational_rules import list_rules

            for rule in await list_rules(actor):
                since = rule["state"]["firing_since"]
                if since is not None:
                    operational.append(NotificationItem(
                        id=f"health:{rule['rule_id']}:{rule['revision']}:{since.isoformat()}",
                        kind="health", source="Operational alerts",
                        title=rule["definition"]["name"],
                        detail=rule["definition"]["severity"], at=since,
                        target_id=str(rule["rule_id"]),
                    ))
        access = await (
            await scope.connection.execute(_ACCESS, (actor.principal, actor.principal, LIMIT))
        ).fetchall()
        runs = await (
            await scope.connection.execute(_RUNS, (actor.principal, _roles(user), LIMIT))
        ).fetchall()
        mentions = await (
            await scope.connection.execute(
                _MENTIONS, (actor.principal, mention_pattern(actor.principal), LIMIT)
            )
        ).fetchall()
        suggestions = await (
            await scope.connection.execute(
                _AUTOPILOT, (actor.principal, actor.principal, LIMIT)
            )
        ).fetchall()
    items = [_task_item(dict(row)) for row in tasks] + [_share_item(dict(row)) for row in shares]
    items += [_agent_item(dict(row)) for row in agents]
    items += [_alert_item(dict(row)) for row in alerts]
    items += operational
    items += [_access_item(dict(row)) for row in access]
    items += [_run_item(dict(row)) for row in runs]
    items += [_mention_item(dict(row)) for row in mentions]
    items += [_autopilot_item(dict(row)) for row in suggestions]
    items.sort(key=lambda item: item.at, reverse=True)
    items = items[:LIMIT]
    through, ids = _read_state(await read_value(actor, actor.principal, READ_KEY))
    for item in items:
        item.read = item.id in ids or (through is not None and item.at <= through)
    return NotificationsResponse(items=items, unread=sum(not item.read for item in items))


async def mark_read(user: dict, body: MarkRead) -> NotificationsResponse:
    actor = actor_for(user)
    through, ids = _read_state(await read_value(actor, actor.principal, READ_KEY))
    if body.all:
        through, ids = datetime.now(UTC), set()
    else:
        ids |= set(body.ids)
    value = json.dumps(
        {"through": through.isoformat() if through else None, "ids": sorted(ids)[-KEEP_IDS:]},
        separators=(",", ":"),
    )
    await write_values(actor, actor.principal, {READ_KEY: value})
    return await feed(user)
