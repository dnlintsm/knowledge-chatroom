"""The platform admins, the workspace inventory and adding an Owner (platform.py).

The rules any client sees (who may ask, no content, the audit, recovery
without and with `fullAccess`) are in the conformance suite
(packages/contracts/conformance/workspaces.test.ts). These need the database:
sign-in times, departures, groups, local mode and the settings.
"""

from __future__ import annotations

import time

import anyio
import psycopg
import pytest
from support import SECRET, URL, Client, join, storage_token, user

from api import tokens
from api.config import ConfigError, settings_from_env
from api.platform import parse_admins
from api.workspaces import SHARED_EMAIL

pytestmark = [
    pytest.mark.skipif(not URL, reason="needs TEST_DATABASE_URL"),
    pytest.mark.anyio,
]

ADMIN = user("test|admin", "Admin")
ALICE = user("test|alice", "Alice")
BOB = user("test|bob", "Bob")


async def _id(api, who) -> str:
    """Their user id. Alice signs in first and owns the default workspace; she adds anyone else to it."""
    if who is ALICE:
        return (await api.get("/access", headers=who)).json()["me"]["id"]
    [found] = await join(api, ALICE, who)
    return found


async def _lab(api) -> tuple[str, str, str]:
    """Alice's workspace, with Bob as a Member who reads its root; their ids."""
    alice_id, bob_id = await _id(api, ALICE), await _id(api, BOB)
    lab = (await api.post("/workspaces", headers=ALICE, json={"name": "Lab"})).json()["id"]
    added = await api.post(
        f"/workspaces/{lab}/members",
        headers=ALICE,
        json={"userId": bob_id, "role": "member", "access": "viewer"},
    )
    assert added.status_code == 201
    return lab, alice_id, bob_id


async def _entry(api, lab: str, headers=ADMIN) -> dict:
    listed = await api.get("/platform/workspaces", headers=headers)
    assert listed.status_code == 200, listed.text
    return next(w for w in listed.json()["workspaces"] if w["id"] == lab)


async def test_only_the_admins_it_names_by_subject_or_email(database):
    # Nobody is one by default.
    async with Client(database, SECRET) as (api, _app):
        assert (await api.get("/platform/workspaces", headers=ADMIN)).status_code == 403
    async with Client(database, SECRET, platform_admins="ADMIN@example.com, test|alice") as (
        api,
        _app,
    ):
        assert (await api.get("/platform/workspaces", headers=ADMIN)).status_code == 200
        assert (await api.get("/platform/workspaces", headers=ALICE)).status_code == 200
        refused = await api.get("/platform/workspaces", headers=BOB)
        assert refused.status_code == 403 and "PLATFORM_ADMINS" in refused.json()["error"]
        token = await api.get("/platform/workspaces", headers=storage_token("test|admin"))
        assert token.status_code == 403
        assert (await api.get("/platform/nothing", headers=ADMIN)).status_code == 404


def _app_token(sub: str, email: str | None) -> dict[str, str]:
    """The app's X-Knowledge-User for a session with, or without, an email it trusts."""
    claims = {"sub": sub, "name": "Someone", "exp": int(time.time()) + 3600}
    if email:
        claims["email"] = email
    return {tokens.IDENTITY_HEADER: tokens.sign(claims, SECRET)}


async def _email(database: str, subject: str) -> str | None:
    async with await psycopg.AsyncConnection.connect(database) as conn:
        cur = await conn.execute("SELECT email FROM users WHERE subject = %s", (subject,))
        (email,) = await cur.fetchone()  # type: ignore[misc]
    return email


async def test_an_email_the_app_stops_vouching_for_stops_counting(database):
    """
    Admin lists match on the stored email. The app now leaves out an
    email the provider didn't verify, and that must clear one stored earlier,
    or an account that once claimed an admin's address would keep the match.
    """
    async with Client(database, SECRET, platform_admins="admin@example.com") as (api, _app):
        claimed = _app_token("test|mallory", "admin@example.com")
        assert (await api.get("/platform/workspaces", headers=claimed)).status_code == 200
        # A storage token carries no email at all: that says nothing about it.
        assert (await api.get("/access", headers=storage_token("test|mallory"))).status_code == 200
        assert await _email(database, "test|mallory") == "admin@example.com"
        # The app's own token without it is the provider's word.
        unverified = _app_token("test|mallory", None)
        assert (await api.get("/platform/workspaces", headers=unverified)).status_code == 403
        assert await _email(database, "test|mallory") is None
        # A verified email later counts again.
        assert (await api.get("/platform/workspaces", headers=claimed)).status_code == 200
        assert await _email(database, "test|mallory") == "admin@example.com"


async def test_an_email_two_accounts_share_names_nobody(database):
    """Never the most recent of several accounts with one email."""
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        lab, _alice, bob_id = await _lab(api)
        found = await api.get(f"/workspaces/{lab}/lookup?email=bob@example.com", headers=ALICE)
        assert found.status_code == 200 and found.json()["user"]["id"] == bob_id
        # A second account signs in with Bob's address.
        assert (
            await api.get("/workspaces", headers=_app_token("test|bob2", "Bob@example.com"))
        ).status_code == 200
        for path, headers in (
            (f"/workspaces/{lab}/lookup?email=bob@example.com", ALICE),
            ("/platform/users?email=BOB@example.com", ADMIN),
        ):
            answer = await api.get(path, headers=headers)
            assert answer.status_code == 404 and answer.json()["error"] == SHARED_EMAIL, path
        # Alice's is still hers alone.
        alone = await api.get("/platform/users?email=alice@example.com", headers=ADMIN)
        assert alone.status_code == 200
    # Named by the shared address, neither account is an admin; one named by subject is.
    named = "bob@example.com, test|admin"
    bob, bob2 = (
        _app_token("test|bob", "bob@example.com"),
        _app_token("test|bob2", "Bob@example.com"),
    )
    async with Client(database, SECRET, platform_admins=named) as (api, _app):
        alice_id = await _signed_in(api, ALICE, "alice")
        admin_id = await _signed_in(api, ADMIN, "admin")
        for who in (bob, bob2):
            standing = await api.get("/platform", headers=who)
            assert standing.json() == {"admin": False, "managesAdmins": False, "newReports": None}
            refused = await api.post("/platform/admins", headers=who, json={"userId": alice_id})
            assert refused.status_code == 403
        added = await api.post("/platform/admins", headers=ADMIN, json={"userId": alice_id})
        assert added.status_code == 200, added.text
        for who in (bob, bob2):
            refused = await api.delete(f"/platform/admins/{alice_id}", headers=who)
            assert refused.status_code == 403
        # The list says the same: the address is an entry that names nobody.
        listed = (await api.get("/platform/admins", headers=ADMIN)).json()["admins"]
        assert [(a["id"], a["entry"], a["onServer"]) for a in listed] == [
            (admin_id, None, True),
            (alice_id, None, False),
            (None, "bob@example.com", True),
        ]
        # So Bob can be added by account, which gives him the role but not the list.
        added = await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
        assert added.status_code == 200, added.text
        standing = await api.get("/platform", headers=bob)
        assert standing.json() == {"admin": True, "managesAdmins": False, "newReports": 0}
    # Naming his subject does, whoever else has the address.
    async with Client(database, SECRET, platform_admins="test|bob") as (api, _app):
        standing = await api.get("/platform", headers=bob)
        assert standing.json() == {"admin": True, "managesAdmins": True, "newReports": 0}
        removed = await api.delete(f"/platform/admins/{alice_id}", headers=bob)
        assert removed.status_code == 200
        assert (await api.get("/platform", headers=bob2)).json()["admin"] is False


async def test_an_email_that_becomes_shared_stops_naming_its_first_account(database):
    async with Client(database, SECRET, platform_admins="admin@example.com") as (api, _app):
        await _signed_in(api, ADMIN, "admin")
        assert (await api.get("/platform", headers=ADMIN)).json()["managesAdmins"] is True
        second = _app_token("test|second", "ADMIN@example.com")
        assert (await api.get("/platform/admins", headers=second)).status_code == 403
        assert (await api.get("/platform/admins", headers=ADMIN)).status_code == 403
        # Once the other account no longer has it, it names the first again.
        await api.get("/platform", headers=_app_token("test|second", None))
        assert (await api.get("/platform/admins", headers=ADMIN)).status_code == 200


async def test_in_local_mode_the_local_user_is_an_admin_and_cant_be_made_an_owner(database):
    async with Client(database, None) as (api, _app):
        listed = await api.get("/platform/workspaces")
        assert listed.status_code == 200
        default = listed.json()["workspaces"][0]
        assert default["slug"] == "default" and default["fullAccessHeld"] is False
        async with await psycopg.AsyncConnection.connect(database) as conn:
            cur = await conn.execute("SELECT id FROM users WHERE subject = 'local'")
            (local,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
        refused = await api.post(
            f"/platform/workspaces/{default['id']}/owners", json={"userId": str(local)}
        )
        assert refused.status_code == 400


async def test_full_access_held_counts_only_members_who_signed_in_lately(database):
    async with Client(database, SECRET, platform_admins="test|admin", recovery_idle_days=30) as (
        api,
        _app,
    ):
        lab, alice_id, bob_id = await _lab(api)
        entry = await _entry(api, lab)
        assert entry["fullAccessHeld"] is True
        assert [o["id"] for o in entry["owners"]] == [alice_id]
        assert entry["owners"][0]["email"] == "alice@example.com"
        assert entry["owners"][0]["lastSeenAt"].endswith("Z")
        assert entry["memberCount"] == 2 and entry["lastActiveAt"] is not None
        async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
            await conn.execute(
                "UPDATE users SET last_seen_at = now() - interval '31 days' WHERE id = %s",
                (alice_id,),
            )
            assert (await _entry(api, lab))["fullAccessHeld"] is False
        # Through a group counts too, for someone who signed in lately.
        in_lab = {**ALICE, "X-Knowledge-Workspace": lab}
        group = (
            await api.post(
                "/access/groups", headers=in_lab, json={"parentId": None, "name": "Leads"}
            )
        ).json()["id"]
        assert (
            await api.put(f"/access/groups/{group}/members/{bob_id}", headers=in_lab)
        ).status_code == 200
        shared = await api.post(
            "/access/grants",
            headers=in_lab,
            json={"node": None, "principalType": "group", "principalId": group, "role": "owner"},
        )
        assert shared.status_code == 200, shared.text
        assert (await _entry(api, lab))["fullAccessHeld"] is True


async def test_full_access_raises_an_existing_root_grant_and_audits_it(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        lab, _alice_id, bob_id = await _lab(api)
        admin_id = await _id(api, ADMIN)
        added = await api.post(
            f"/platform/workspaces/{lab}/owners",
            headers=ADMIN,
            json={"userId": bob_id.upper(), "fullAccess": True},
        )
        assert added.status_code == 200, added.text
        assert bob_id in [o["id"] for o in added.json()["workspace"]["owners"]]
        async with await psycopg.AsyncConnection.connect(database) as conn:
            cur = await conn.execute(
                "SELECT role FROM grants WHERE workspace_id = %s AND node_id IS NULL "
                "AND principal_type = 'user' AND principal_id = %s",
                (lab, bob_id),
            )
            assert await cur.fetchall() == [("owner",)]
            cur = await conn.execute(
                "SELECT actor_id::text, action, target FROM audit_log "
                "WHERE workspace_id = %s AND actor_id = %s ORDER BY id",
                (lab, admin_id),
            )
            logged = await cur.fetchall()
        assert [(a, act) for a, act, _ in logged] == [
            (admin_id, "platform.owner"),
            (admin_id, "grant.set"),
        ]
        assert logged[0][2] == {"user": bob_id, "previous": "member"}
        assert logged[1][2]["recovery"] is True and logged[1][2]["principalId"] == bob_id
        # The admin is still no member.
        assert (await api.get(f"/workspaces/{lab}", headers=ADMIN)).status_code == 404


async def test_adding_someone_who_left_clears_their_departure(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        _lab_id, _alice_id, bob_id = await _lab(api)
        # Bob leaves the default workspace; made its Owner, signing in keeps him there.
        default = (await api.get("/workspaces", headers=BOB)).json()["workspaces"][0]["id"]
        assert (
            await api.delete(f"/workspaces/{default}/members/{bob_id}", headers=BOB)
        ).status_code == 200
        added = await api.post(
            f"/platform/workspaces/{default}/owners", headers=ADMIN, json={"userId": bob_id}
        )
        assert added.status_code == 200
        async with await psycopg.AsyncConnection.connect(database) as conn:
            cur = await conn.execute(
                "SELECT count(*) FROM workspace_departures WHERE workspace_id = %s AND user_id = %s",
                (default, bob_id),
            )
            assert await cur.fetchone() == (0,)
        roles = (await api.get("/workspaces", headers=BOB)).json()["workspaces"]
        assert {"id": default, "role": "owner"}.items() <= roles[0].items()


async def _signed_in(api, who, name: str) -> str:
    """Their user id, once they have signed in (without joining a workspace)."""
    assert (await api.get("/workspaces", headers=who)).status_code == 200
    found = await api.get(f"/platform/users?email={name}@example.com", headers=ADMIN)
    return found.json()["user"]["id"]


async def test_the_list_shows_both_sources_and_entries_nobody_matches(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        admin_id = await _signed_in(api, ADMIN, "admin")
        bob_id = await _signed_in(api, BOB, "bob")
        added = await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id.upper()})
        assert added.status_code == 200, added.text
    # The server then names Bob too, and someone who has never signed in.
    named = "test|admin, BOB@example.com, kc|nobody"
    async with Client(database, SECRET, platform_admins=named) as (api, _app):
        listed = (await api.get("/platform/admins", headers=BOB)).json()
        assert listed["managesAdmins"] is True
        admin, bob, nobody = listed["admins"]
        assert (admin["id"], admin["onServer"], admin["added"]) == (admin_id, True, None)
        assert (bob["id"], bob["onServer"], bob["added"]["by"]["id"]) == (bob_id, True, admin_id)
        assert (nobody["id"], nobody["entry"], nobody["onServer"]) == (None, "kc|nobody", True)
        # Adding him again is refused; removing takes away only the role given here.
        again = await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
        assert again.status_code == 409
        removed = await api.delete(f"/platform/admins/{bob_id}", headers=ADMIN)
        assert removed.status_code == 200
        assert removed.json()["admins"][1]["added"] is None
        assert (await api.get("/platform", headers=BOB)).json()["admin"] is True
        assert (await api.delete(f"/platform/admins/{bob_id}", headers=ADMIN)).status_code == 409


async def test_an_added_admin_keeps_the_role_when_the_setting_is_emptied(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        await _signed_in(api, ADMIN, "admin")
        bob_id = await _signed_in(api, BOB, "bob")
        await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
    async with Client(database, SECRET) as (api, _app):
        assert (await api.get("/platform/workspaces", headers=ADMIN)).status_code == 403
        assert (await api.get("/platform", headers=BOB)).json() == {
            "admin": True,
            "managesAdmins": False,
            "newReports": 0,
        }


async def test_an_email_that_changes_hands_gives_nobody_the_role(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        await _signed_in(api, ADMIN, "admin")
        bob_id = await _signed_in(api, BOB, "bob")
        await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
        taker = _app_token("test|taker", "bob@example.com")
        assert (await api.get("/platform/workspaces", headers=taker)).status_code == 403
        # And Bob keeps it without the address.
        moved = _app_token("test|bob", "robert@example.com")
        assert (await api.get("/platform/workspaces", headers=moved)).status_code == 200


async def test_removing_an_admin_refuses_the_owner_they_are_making(database):
    """Whichever comes first: the change waits for the removal, and is refused after it."""
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        lab, _alice_id, bob_id = await _lab(api)
        await _signed_in(api, ADMIN, "admin")
        carol = user("test|carol", "Carol")
        carol_id = await _signed_in(api, carol, "carol")
        await api.post("/platform/admins", headers=ADMIN, json={"userId": carol_id})
        answers = []

        async def make_owner():
            answers.append(
                await api.post(
                    f"/platform/workspaces/{lab}/owners", headers=carol, json={"userId": bob_id}
                )
            )

        async with (
            anyio.create_task_group() as tasks,
            await psycopg.AsyncConnection.connect(database) as conn,
            await psycopg.AsyncConnection.connect(database, autocommit=True) as watch,
        ):
            # A removal under way: Carol's request passes its first check, then waits.
            await conn.execute("DELETE FROM platform_admins WHERE user_id = %s", (carol_id,))
            tasks.start_soon(make_owner)
            with anyio.fail_after(10):
                while not await _waiting(watch):
                    await anyio.sleep(0.02)
            assert answers == []
            await conn.commit()
        assert answers[0].status_code == 403, answers[0].text
        assert bob_id not in [o["id"] for o in (await _entry(api, lab))["owners"]]


async def test_a_removal_waits_for_the_change_an_admin_is_making(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        lab, _alice_id, bob_id = await _lab(api)
        await _signed_in(api, ADMIN, "admin")
        carol = user("test|carol", "Carol")
        carol_id = await _signed_in(api, carol, "carol")
        await api.post("/platform/admins", headers=ADMIN, json={"userId": carol_id})
        done: dict[str, int] = {}

        async def make_owner():
            path = f"/platform/workspaces/{lab}/owners"
            answer = await api.post(path, headers=carol, json={"userId": bob_id})
            done["owner"] = answer.status_code

        async def remove():
            answer = await api.delete(f"/platform/admins/{carol_id}", headers=ADMIN)
            done["removal"] = answer.status_code

        async with (
            anyio.create_task_group() as tasks,
            await psycopg.AsyncConnection.connect(database) as conn,
            await psycopg.AsyncConnection.connect(database, autocommit=True) as watch,
        ):
            # Hold the workspace, so making the Owner stops after its check.
            await conn.execute("SELECT 1 FROM workspaces WHERE id = %s FOR UPDATE", (lab,))
            for waiting, start in enumerate((make_owner, remove), 1):
                tasks.start_soon(start)
                with anyio.fail_after(10):
                    while await _waiting(watch) < waiting:
                        await anyio.sleep(0.02)
            assert done == {}
            await conn.commit()
        assert done == {"owner": 200, "removal": 200}
        assert (await api.get("/platform/workspaces", headers=carol)).status_code == 403


async def _waiting(conn) -> int:
    """How many of this database's connections wait for another's lock."""
    cur = await conn.execute(
        "SELECT count(*) FROM pg_stat_activity "
        "WHERE datname = current_database() AND wait_event_type = 'Lock'"
    )
    return (await cur.fetchone())[0]


async def test_adding_and_removing_at_once_leaves_the_log_agreeing_with_the_list(database):
    async with Client(database, SECRET, platform_admins="test|admin") as (api, _app):
        await _signed_in(api, ADMIN, "admin")
        bob_id = await _signed_in(api, BOB, "bob")

        async def change(add: bool):
            if add:
                answer = await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
            else:
                answer = await api.delete(f"/platform/admins/{bob_id}", headers=ADMIN)
            assert answer.status_code in (200, 404), answer.text

        async with anyio.create_task_group() as tasks:
            for i in range(12):
                tasks.start_soon(change, i % 2 == 0)
        listed = (await api.get("/platform/admins", headers=ADMIN)).json()["admins"]
        entries = (await api.get("/platform/activity", headers=ADMIN)).json()["entries"]
        actions = [e["action"] for e in reversed(entries)]
        assert actions == ["admin.add", "admin.remove"] * (len(actions) // 2) + ["admin.add"] * (
            len(actions) % 2
        )
        assert any(a["id"] == bob_id for a in listed) is (actions[-1] == "admin.add")


async def test_without_login_the_local_user_is_the_only_admin(database):
    async with Client(database, SECRET) as (api, _app):
        assert (await api.get("/workspaces", headers=BOB)).status_code == 200
    async with await psycopg.AsyncConnection.connect(database) as conn:
        cur = await conn.execute("SELECT id FROM users WHERE subject = 'test|bob'")
        (bob_id,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
    async with Client(database, None) as (api, _app):
        assert (await api.get("/platform")).json() == {
            "admin": True,
            "managesAdmins": False,
            "newReports": 0,
        }
        listed = (await api.get("/platform/admins")).json()["admins"]
        assert len(listed) == 1 and listed[0]["onServer"] is True
        refused = await api.post("/platform/admins", json={"userId": str(bob_id)})
        assert refused.status_code == 403 and "no login" in refused.json()["error"]


def test_the_settings():
    assert parse_admins(" A@x.org,  kc|Bob ,,") == frozenset({"a@x.org", "kc|bob"})
    assert parse_admins(None) == frozenset()
    settings = settings_from_env(
        {"AUTH_MODE": "local", "PLATFORM_ADMINS": "a@x.org", "RECOVERY_IDLE_DAYS": "14"}
    )
    assert settings.platform_admins == "a@x.org" and settings.recovery_idle_days == 14
    assert settings_from_env({"AUTH_MODE": "local"}).recovery_idle_days == 90
    # No upper limit, unlike REPORT_RETENTION_DAYS.
    longest = settings_from_env({"AUTH_MODE": "local", "RECOVERY_IDLE_DAYS": "36501"})
    assert longest.recovery_idle_days == 36501
    for bad in ("0", "-3", "soon"):
        with pytest.raises(ConfigError):
            settings_from_env({"AUTH_MODE": "local", "RECOVERY_IDLE_DAYS": bad})
