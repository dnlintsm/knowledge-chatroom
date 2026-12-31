"""Reports people send from inside the app (reports.py), against Postgres and an object store.

What any client sees is in the conformance suite too
(packages/contracts/conformance/workspaces.test.ts, "reports").
"""

from __future__ import annotations

import base64
import dataclasses
import os
import uuid

import psycopg
import pytest
from support import DEFAULT_WS, SECRET, URL, Client, join, storage_token, user

from api import reports
from api.blobs import BlobStore, S3Settings, is_not_found
from api.config import ConfigError, settings_from_env

pytestmark = [
    pytest.mark.skipif(
        not URL or not os.environ.get("S3_ENDPOINT"), reason="needs TEST_DATABASE_URL, S3_ENDPOINT"
    ),
    pytest.mark.anyio,
]

ADMIN = user("test|admin", "Admin")
ALICE = user("test|alice", "Alice")
BOB = user("test|bob", "Bob")
PNG = b"\x89PNG\r\n\x1a\n" + b"pixels"
JPEG = b"\xff\xd8\xff\xe0" + b"more pixels"
WEBP = b"RIFF\x00\x00\x00\x00WEBPVP8 "
DETAILS = {
    "version": "0.5.0",
    "screen": "files",
    "place": "node",
    "browser": "A browser",
    "language": "en",
}


def _client(database: str, **settings) -> Client:
    return Client(
        database,
        SECRET,
        **{
            "s3": S3Settings.from_env(os.environ),
            "platform_admins": "test|admin",
            **settings,
        },
    )


def _body(*images: bytes, **more) -> dict:
    return {
        "kind": "problem",
        "message": "The list is empty",
        "workspaceId": None,
        "details": DETAILS,
        "screenshots": [{"data": base64.b64encode(i).decode()} for i in images],
        **more,
    }


async def _sent(api, who, *images: bytes, **more) -> dict:
    answer = await api.post("/reports", headers=who, json=_body(*images, **more))
    assert answer.status_code == 201, answer.text
    return answer.json()["report"]


async def _delete(api, report: str, revision: int = 1):
    headers = {**ADMIN, "If-Match": f'"{revision}"'}
    return await api.delete(f"/platform/reports/{report}", headers=headers)


async def _sql(database: str, query, *params) -> list[tuple]:
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        cur = await conn.execute(query, params)
        return await cur.fetchall() if cur.description else []


async def _stored(app, attachment: str) -> bool:
    try:
        await app.state.storage.blobs.get_object(reports.object_key(attachment))
    except Exception as err:
        assert is_not_found(err), err
        return False
    return True


async def test_a_report_reaches_the_admins_and_its_sender_never_sees_the_note(database):
    async with _client(database) as (api, _app):
        await join(api, ALICE, BOB)
        sent = await _sent(api, BOB, PNG, JPEG, WEBP, workspaceId=DEFAULT_WS, message="  Broken\n")
        assert (sent["message"], sent["status"], sent["details"]) == ("Broken", "new", DETAILS)
        # The type is what the bytes are.
        assert [a["mime"] for a in sent["attachments"]] == ["image/png", "image/jpeg", "image/webp"]
        assert (await api.get("/platform", headers=ADMIN)).json()["newReports"] == 1
        assert (await api.get("/platform", headers=BOB)).json()["newReports"] is None
        [seen] = (await api.get("/platform/reports", headers=ADMIN)).json()["reports"]
        assert seen["from"]["email"] == "bob@example.com"
        assert seen["workspace"]["id"] == DEFAULT_WS
        changed = await api.patch(
            f"/platform/reports/{sent['id']}",
            headers=ADMIN,
            json={
                "revision": seen["revision"],
                "status": "fixed",
                "fixedVersion": "0.6.0",
                "note": "Dup",
            },
        )
        assert changed.status_code == 200, changed.text
        assert changed.json()["report"]["note"] == "Dup"
        # The sender, and an admin who sends one of their own, get no note.
        [own] = (await api.get("/reports", headers=BOB)).json()["reports"]
        assert (own["status"], own["fixedVersion"]) == ("fixed", "0.6.0")
        mine = await _sent(api, ADMIN)
        await api.patch(
            f"/platform/reports/{mine['id']}", headers=ADMIN, json={"revision": 1, "note": "Secret"}
        )
        answer = await api.get("/reports", headers=ADMIN)
        assert [r["id"] for r in answer.json()["reports"]] == [mine["id"]]
        assert "Secret" not in answer.text and "note" not in answer.json()["reports"][0]


async def test_nobody_else_reads_or_changes_reports(database):
    async with _client(database) as (api, _app):
        await join(api, ALICE, BOB)
        sent = await _sent(api, BOB)
        assert (await api.get("/reports", headers=ALICE)).json() == {
            "reports": [],
            "next": None,
            "retentionDays": 90,
        }
        path = f"/platform/reports/{sent['id']}"
        for method, where, body in (
            ("GET", "/platform/reports", None),
            ("PATCH", path, {"revision": 1, "status": "closed"}),
            ("DELETE", path, None),
        ):
            # Its sender doesn't either, and Claude has no part in it, acting for an admin.
            for who in (ALICE, BOB, storage_token("test|admin")):
                answer = await api.request(method, where, headers=who, json=body)
                assert answer.status_code == 403, (method, who)
        token = storage_token("test|bob")
        assert (await api.post("/reports", headers=token, json=_body())).status_code == 403
        assert (await api.get("/reports", headers=token)).status_code == 403
        assert (await api.get("/reports")).status_code == 401


async def test_postgres_keeps_reports_to_their_senders(database):
    async with _client(database) as (api, app):
        await join(api, ALICE, BOB)
        sent = await _sent(api, BOB, PNG)
        if not app.state.storage.row_security:
            pytest.skip("row-level security is off for this database user")
        ids = dict(await _sql(database, "SELECT subject, id FROM users"))

        async def as_(subject: str, query, *params):
            async with await psycopg.AsyncConnection.connect(database) as conn:
                await conn.execute("SET LOCAL ROLE knowledge_user")
                await conn.execute(
                    "SELECT set_config('app.user_id', %s, true)", (str(ids[subject]),)
                )
                cur = await conn.execute(query, params)
                return await cur.fetchall() if cur.description else []

        for table in ("reports", "report_attachments"):
            assert len(await as_("test|bob", f"SELECT 1 FROM {table}")) == 1
            assert await as_("test|alice", f"SELECT 1 FROM {table}") == []
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await as_(
                "test|alice",
                "INSERT INTO reports (user_id, kind, message) VALUES (%s, 'idea', 'x')",
                ids["test|bob"],
            )
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await as_("test|bob", "UPDATE reports SET status = 'fixed' WHERE id = %s", sent["id"])
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await as_("test|bob", "SELECT * FROM report_object_cleanup")


async def test_a_screenshot_is_read_through_its_report_by_who_may_right_now(database):
    async with _client(database) as (api, _app):
        [bob_id] = await join(api, ALICE, BOB)
        sent = await _sent(api, ALICE, PNG)
        other = await _sent(api, ALICE, JPEG)
        path = f"/reports/{sent['id']}/attachments/{sent['attachments'][0]['id']}"
        for who in (ALICE, ADMIN):
            answer = await api.get(path, headers=who)
            assert (answer.status_code, answer.content) == (200, PNG)
            assert answer.headers["content-type"] == "image/png"
            assert answer.headers["cache-control"] == "no-store"
            assert answer.headers["content-security-policy"] == "sandbox"
            assert answer.headers["x-content-type-options"] == "nosniff"
        assert (await api.get(path, headers=BOB)).status_code == 404
        assert (await api.get(path, headers=storage_token("test|alice"))).status_code == 403
        # Not through another report's address, for someone who may read both.
        crossed = f"/reports/{other['id']}/attachments/{sent['attachments'][0]['id']}"
        assert (await api.get(crossed, headers=ADMIN)).status_code == 404
        # An admin reads it until they no longer are one.
        await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
        assert (await api.get(path, headers=BOB)).status_code == 200
        await api.delete(f"/platform/admins/{bob_id}", headers=ADMIN)
        assert (await api.get(path, headers=BOB)).status_code == 404


async def test_deleting_a_report_deletes_its_screenshots(database):
    async with _client(database) as (api, app):
        sent = await _sent(api, ALICE, PNG, JPEG)
        ids = [a["id"] for a in sent["attachments"]]
        assert [await _stored(app, i) for i in ids] == [True, True]
        assert await _sql(database, "SELECT * FROM report_object_cleanup") == []
        gone = await _delete(api, sent["id"])
        assert gone.status_code == 204
        assert [await _stored(app, i) for i in ids] == [False, False]
        assert await _sql(database, "SELECT * FROM report_object_cleanup") == []
        address = f"/reports/{sent['id']}/attachments/{ids[0]}"
        assert (await api.get(address, headers=ALICE)).status_code == 404
        again = await _delete(api, sent["id"])
        assert again.status_code == 404


async def test_a_deletion_the_store_misses_is_tried_again(database, monkeypatch):
    async with _client(database) as (api, app):
        sent = await _sent(api, ALICE, PNG)
        blobs = app.state.storage.blobs
        [attachment] = [a["id"] for a in sent["attachments"]]

        async def down(key: str) -> None:
            raise OSError("The store is down")

        with monkeypatch.context() as patched:
            patched.setattr(blobs, "delete_object", down)
            gone = await _delete(api, sent["id"])
            assert gone.status_code == 204
        assert await _stored(app, attachment)
        # Due again in a few minutes, so by the next hourly clean-up.
        await _sql(database, "UPDATE report_object_cleanup SET due = due - interval '10 minutes'")
        await reports.clean_up(app.state.pool, blobs, 90)
        assert not await _stored(app, attachment)
        assert await _sql(database, "SELECT * FROM report_object_cleanup") == []


async def test_one_screenshot_the_store_keeps_doesnt_hold_up_the_others(database, monkeypatch):
    async with _client(database) as (api, app):
        sent = await _sent(api, ALICE, PNG, JPEG)
        blobs = app.state.storage.blobs
        stuck, other = [a["id"] for a in sent["attachments"]]
        await _sql(database, "DELETE FROM reports")
        await _sql(
            database,
            "UPDATE report_object_cleanup SET due = now() - interval '1 day' WHERE id = %s",
            stuck,
        )
        delete, tried = blobs.delete_object, []

        async def one_fails(key: str) -> None:
            tried.append(key)
            if key == reports.object_key(stuck):
                raise OSError("Locked")
            await delete(key)

        # The oldest first, and only once in a pass, also when a pass is one at a time.
        monkeypatch.setattr(reports, "CLEANUP_BATCH", 1)
        monkeypatch.setattr(blobs, "delete_object", one_fails)
        await reports.clean_up(app.state.pool, blobs, 90)
        assert tried == [reports.object_key(stuck), reports.object_key(other)]
        assert (await _stored(app, stuck), await _stored(app, other)) == (True, False)
        # It is tried again later, and no report can keep it meanwhile.
        [(left, later, soon)] = await _sql(
            database,
            "SELECT id::text, due > now(), due <= now() + interval '10 minutes' "
            "FROM report_object_cleanup",
        )
        assert (left, later, soon) == (stuck, True, True)


@pytest.fixture
def own_bucket():
    """An object store with a bucket for this test alone, which goes with it, passed or not."""
    settings = S3Settings.from_env(os.environ)
    assert settings is not None
    s3 = dataclasses.replace(settings, bucket=f"versions-{uuid.uuid4()}")
    yield s3
    store = BlobStore(s3)._client
    try:
        pages = store.get_paginator("list_object_versions").paginate(Bucket=s3.bucket)
        left = [v for p in pages for v in (*p.get("Versions", ()), *p.get("DeleteMarkers", ()))]
        for version in left:
            store.delete_object(
                Bucket=s3.bucket, Key=version["Key"], VersionId=version["VersionId"]
            )
        store.delete_bucket(Bucket=s3.bucket)
    except Exception as err:
        # The test ended before the server made the bucket.
        if not is_not_found(err):
            raise


async def test_no_version_of_a_screenshot_stays_in_a_versioned_bucket(
    database, monkeypatch, own_bucket
):
    s3 = own_bucket
    async with _client(database, s3=s3) as (api, app):

        def versioning(status: str) -> None:
            app.state.storage.blobs._client.put_bucket_versioning(
                Bucket=s3.bucket, VersioningConfiguration={"Status": status}
            )

        def with_bytes() -> set[str]:
            """The screenshots the store still has a version of; a deletion's marker has no bytes."""
            answer = app.state.storage.blobs._client.list_object_versions(Bucket=s3.bucket)
            return {v["Key"].removeprefix("reports/") for v in answer.get("Versions", [])}

        # Sent before the bucket kept versions, while it did, and after it stopped.
        sent = [await _sent(api, ALICE, PNG)]
        versioning("Enabled")
        sent += [await _sent(api, ALICE, PNG, JPEG), await _sent(api, ALICE, PNG)]
        left = {a["id"] for report in sent for a in report["attachments"]}
        assert with_bytes() == left and len(left) == 4
        for report in sent[:2]:
            assert (await _delete(api, report["id"])).status_code == 204
            left -= {a["id"] for a in report["attachments"]}
            assert with_bytes() == left
        versioning("Suspended")
        sent.append(await _sent(api, ALICE, WEBP))
        for report in sent[2:]:
            assert (await _delete(api, report["id"])).status_code == 204
        assert with_bytes() == set()

        # An upload that failed halfway is deleted at once, and what arrives after that by the clean-up.
        versioning("Enabled")
        blobs = app.state.storage.blobs
        put, stored = blobs.put_object, []

        async def second_fails(key: str, data: bytes, mime: str) -> None:
            if stored:
                raise OSError("The store is down")
            await put(key, data, mime)
            stored.append(key)

        monkeypatch.setattr(blobs, "put_object", second_fails)
        failed = await api.post("/reports", headers=ALICE, json=_body(PNG, JPEG))
        assert failed.status_code == 500 and len(stored) == 1 and with_bytes() == set()
        await put(stored[0], PNG, "image/png")
        await _sql(database, "UPDATE report_object_cleanup SET due = now()")
        await reports.clean_up(app.state.pool, blobs, 90)
        assert with_bytes() == set()
        assert await _sql(database, "SELECT * FROM report_object_cleanup") == []


async def test_a_report_that_isnt_kept_leaves_no_screenshots(database, monkeypatch):
    async with _client(database) as (api, app):
        await _sent(api, ALICE)
        blobs = app.state.storage.blobs
        stored: list[str] = []
        put = blobs.put_object

        # The second screenshot can't be stored.
        async def second_fails(key: str, data: bytes, mime: str) -> None:
            if stored:
                raise OSError("The store is down")
            await put(key, data, mime)
            stored.append(key.removeprefix("reports/"))

        with monkeypatch.context() as patched:
            patched.setattr(blobs, "put_object", second_fails)
            failed = await api.post("/reports", headers=ALICE, json=_body(PNG, JPEG))
            assert failed.status_code == 500
        assert len(stored) == 1 and not await _stored(app, stored[0])

        # Every screenshot is stored, and then the row is refused.
        async def remember(key: str, data: bytes, mime: str) -> None:
            await put(key, data, mime)
            stored.append(key.removeprefix("reports/"))

        stored.clear()
        monkeypatch.setattr(blobs, "put_object", remember)
        elsewhere = "00000000-0000-4000-8000-00000000dead"
        refused = await api.post(
            "/reports", headers=ALICE, json=_body(PNG, JPEG, workspaceId=elsewhere)
        )
        assert refused.status_code == 400
        assert len(stored) == 2 and not any([await _stored(app, i) for i in stored])
        assert len((await api.get("/reports", headers=ALICE)).json()["reports"]) == 1

        # Both attempts are still listed, for bytes that arrive late, and go within the hour.
        assert len(await _sql(database, "SELECT * FROM report_object_cleanup")) == 4
        await put(reports.object_key(stored[0]), PNG, "image/png")
        await reports.clean_up(app.state.pool, blobs, 90)
        assert await _stored(app, stored[0])
        await _sql(database, "UPDATE report_object_cleanup SET due = now() - interval '1 minute'")
        await reports.clean_up(app.state.pool, blobs, 90)
        assert not await _stored(app, stored[0])
        assert await _sql(database, "SELECT * FROM report_object_cleanup") == []


async def test_a_row_cant_keep_a_screenshot_about_to_be_deleted(database):
    async with _client(database) as (api, _app):
        sent = await _sent(api, ALICE)
        insert = (
            "INSERT INTO report_attachments (id, report_id, position, mime, size) "
            "VALUES (%s, %s, 0, 'image/png', 1)"
        )
        late = "00000000-0000-4000-8000-00000000beef"
        for due in (None, "5 minutes"):
            if due:
                await _sql(
                    database,
                    "INSERT INTO report_object_cleanup VALUES (%s, now() + %s::interval)",
                    late,
                    due,
                )
            with pytest.raises(psycopg.errors.RaiseException):
                await _sql(database, insert, late, sent["id"])


async def test_screenshots_go_a_while_after_a_report_is_closed(database):
    async with _client(database) as (api, app):
        old, reopened, recent = [await _sent(api, ALICE, PNG) for _ in range(3)]
        for report in (old, reopened, recent):
            closed = await api.patch(
                f"/platform/reports/{report['id']}",
                headers=ADMIN,
                json={"revision": 1, "status": "closed"},
            )
            assert closed.status_code == 200
        await _sql(
            database,
            "UPDATE reports SET closed_at = now() - interval '91 days' WHERE id = ANY(%s)",
            [old["id"], reopened["id"]],
        )
        # Fixed after closed is still since then; open again starts over.
        path = "/platform/reports/{}"
        await api.patch(
            path.format(old["id"]), headers=ADMIN, json={"revision": 2, "status": "fixed"}
        )
        await api.patch(
            path.format(reopened["id"]), headers=ADMIN, json={"revision": 2, "status": "planned"}
        )
        await reports.clean_up(app.state.pool, app.state.storage.blobs, 90)
        shown = {
            r["id"]: r
            for r in (await api.get("/platform/reports", headers=ADMIN)).json()["reports"]
        }
        assert shown[old["id"]]["attachments"] == []
        assert shown[old["id"]]["cleanedAt"] is not None
        assert not await _stored(app, old["attachments"][0]["id"])
        # The report stays.
        assert shown[old["id"]]["message"] == "The list is empty"
        for report in (reopened, recent):
            assert shown[report["id"]]["attachments"] == report["attachments"]
            assert await _stored(app, report["attachments"][0]["id"])


CHAT = {"question": "What is the dose?", "answer": "Five."}


async def test_chat_text_goes_a_while_after_a_report_is_closed(database):
    async with _client(database) as (api, app):
        run = {**DETAILS, "run": "3f2c1a00-run"}
        old = await _sent(api, ALICE, chat=CHAT, details=run)
        both = await _sent(api, ALICE, PNG, chat=CHAT)
        bare = await _sent(api, ALICE)
        recent, waiting = [await _sent(api, ALICE, chat=CHAT) for _ in range(2)]
        assert old["chat"] == CHAT and old["details"] == run and bare["chat"] is None
        for report in (old, both, bare, recent):
            closed = await api.patch(
                f"/platform/reports/{report['id']}",
                headers=ADMIN,
                json={"revision": 1, "status": "fixed"},
            )
            assert closed.json()["report"]["chat"] == report["chat"]
        await _sql(
            database,
            "UPDATE reports SET closed_at = now() - interval '91 days' WHERE id = ANY(%s)",
            [old["id"], both["id"], bare["id"]],
        )
        await reports.clean_up(app.state.pool, app.state.storage.blobs, 90)
        shown = {r["id"]: r for r in (await api.get("/reports", headers=ALICE)).json()["reports"]}
        for report in (old, both):
            assert shown[report["id"]]["chat"] is None and shown[report["id"]]["cleanedAt"]
            assert shown[report["id"]]["attachments"] == []
        # The words and the details stay.
        assert shown[old["id"]]["details"] == run
        assert shown[old["id"]]["message"] == "The list is empty"
        for report in (recent, waiting):
            assert shown[report["id"]]["chat"] == CHAT and not shown[report["id"]]["cleanedAt"]
        # Nothing was attached to this one, so nothing was deleted.
        assert shown[bare["id"]]["cleanedAt"] is None
        # Once is enough: the next clean-up changes none of them.
        revisions = "SELECT id, revision, cleaned_at FROM reports ORDER BY seq"
        before = await _sql(database, revisions)
        await reports.clean_up(app.state.pool, app.state.storage.blobs, 90)
        assert await _sql(database, revisions) == before


async def test_a_change_names_the_report_it_is_for_and_checks_the_admin_again(database):
    async with _client(database) as (api, app):
        [bob_id] = await join(api, ALICE, BOB)
        sent = await _sent(api, ALICE)
        path = f"/platform/reports/{sent['id']}"
        first = await api.patch(path, headers=ADMIN, json={"revision": 1, "note": "Mine"})
        assert first.json()["report"]["revision"] == 2
        late = await api.patch(path, headers=ADMIN, json={"revision": 1, "note": "Overwrites"})
        assert late.status_code == 409
        # Only a fixed report has a version, and what isn't named stays.
        fixed = {"revision": 2, "status": "fixed", "fixedVersion": "1.0"}
        assert (await api.patch(path, headers=ADMIN, json=fixed)).json()["report"]["note"] == "Mine"
        again = await api.patch(path, headers=ADMIN, json={"revision": 3, "status": "new"})
        assert again.json()["report"]["fixedVersion"] is None
        for bad in ({}, {"revision": 4}, {"revision": 4, "status": "lost"}, {"note": "x"}):
            assert (await api.patch(path, headers=ADMIN, json=bad)).status_code == 400, bad
        nowhere = "/platform/reports/00000000-0000-4000-8000-00000000dead"
        gone = await api.patch(nowhere, headers=ADMIN, json={"revision": 1, "note": "x"})
        assert gone.status_code == 404

        # Checked when the change is made, not only when the request arrives.
        async def hold(conn):
            await app.state.platform.hold(conn, bob_id)

        with pytest.raises(Exception, match="Only the deployment's admins"):
            await reports.change_report(
                app.state.pool, hold, sent["id"], {"revision": 4, "note": "x"}
            )


async def test_deleting_names_the_report_the_admin_saw(database):
    async with _client(database) as (api, app):
        sent = await _sent(api, ALICE, PNG)
        path = f"/platform/reports/{sent['id']}"
        noted = await api.patch(path, headers=ADMIN, json={"revision": 1, "note": "Look into it"})
        assert noted.json()["report"]["revision"] == 2
        assert (await _delete(api, sent["id"], 1)).status_code == 412
        for named in ({}, {"If-Match": "*"}, {"If-Match": '"two"'}, {"If-Match": '"1", "2"'}):
            refused = await api.delete(path, headers={**ADMIN, **named})
            assert refused.status_code == 400, named
        # What the other admin wrote is there, and so is the screenshot.
        [kept] = (await api.get("/platform/reports", headers=ADMIN)).json()["reports"]
        assert (kept["note"], kept["attachments"]) == ("Look into it", sent["attachments"])
        image = f"/reports/{sent['id']}/attachments/{sent['attachments'][0]['id']}"
        assert (await api.get(image, headers=ADMIN)).content == PNG
        assert (await _delete(api, sent["id"], 2)).status_code == 204


async def test_what_a_report_may_hold(database):
    async with _client(database) as (api, app):
        await _sent(api, ALICE, details=None)
        await _sent(api, ALICE, message="é" * reports.MAX_MESSAGE)
        svg = b"<svg xmlns='http://www.w3.org/2000/svg'/>"
        for more in (
            {"message": " \n"},
            {"message": "x" * (reports.MAX_MESSAGE + 1)},
            {"message": "nul \x00"},
            {"message": None},
            {"kind": "praise"},
            {"workspaceId": "lab"},
            {"details": {**DETAILS, "screen": "Customer recipes"}},
            {"details": {**DETAILS, "browser": "x" * 401}},
            {"details": {"version": "1"}},
            {"details": {**DETAILS, "run": "not a run's id"}},
            {"details": {**DETAILS, "run": "r" * 101}},
            {"details": {**DETAILS, "error": 7}},
            {"details": {**DETAILS, "error": False}},
            {"details": {**DETAILS, "error": {}}},
            {"details": {**DETAILS, "error": "x" * 401}},
            {"chat": "What is the dose?"},
            {"chat": {"question": "What is the dose?"}},
            {"chat": {**CHAT, "answer": "x" * (reports.MAX_CHAT_TEXT + 1)}},
            {"screenshots": None},
            {"screenshots": [{"data": "not base64!"}]},
            {"screenshots": [{"data": base64.b64encode(svg).decode()}]},
            {"screenshots": [{"data": ""}]},
            {"screenshots": [{"data": base64.b64encode(PNG).decode()}] * 4},
        ):
            answer = await api.post("/reports", headers=ALICE, json=_body(**more))
            assert answer.status_code == 400, (more, answer.text)
        # A key the app doesn't know, such as a file's name, isn't kept.
        kept = await _sent(api, ALICE, details={**DETAILS, "file": "secret.md"})
        assert kept["details"] == DETAILS
        # Nor is what else a chat holds.
        full = {**CHAT, "steps": ["read_file"], "chatId": "c1"}
        assert (await _sent(api, ALICE, chat=full))["chat"] == CHAT
        assert (await _sent(api, ALICE, chat={"question": " ", "answer": ""}))["chat"] is None
        nothing = {**DETAILS, "run": None, "error": None}
        assert (await _sent(api, ALICE, details=nothing))["details"] == DETAILS
        # The longest texts fit, whatever they are written in.
        longest = {"question": "劑" * reports.MAX_CHAT_TEXT, "answer": "量" * reports.MAX_CHAT_TEXT}
        words = "很" * reports.MAX_MESSAGE
        assert (await _sent(api, ALICE, chat=longest, message=words))["chat"] == longest
        big = PNG + b"\x00" * reports.MAX_SCREENSHOT_BYTES
        assert (await api.post("/reports", headers=ALICE, json=_body(big))).status_code == 413
        half = PNG + b"\x00" * (4 * 1024 * 1024)
        three = await api.post("/reports", headers=ALICE, json=_body(half, half, half))
        assert three.status_code == 413
        # Another site's form can't send one with the person's cookie.
        form = {**ALICE, "Content-Type": "text/plain"}
        assert (await api.post("/reports", headers=form, content=b"{}")).status_code == 400
        assert await _sql(database, "SELECT * FROM report_object_cleanup") == []
        assert app.state.storage.blobs is not None


async def test_a_person_sends_only_so_many_an_hour(database):
    async with _client(database) as (api, _app):
        await join(api, ALICE, BOB)
        await _sent(api, ALICE)
        await _sql(
            database,
            "INSERT INTO reports (user_id, kind, message) "
            "SELECT user_id, kind, message FROM reports, generate_series(1, %s)",
            reports.MAX_PER_HOUR - 1,
        )
        assert (await api.post("/reports", headers=ALICE, json=_body())).status_code == 429
        await _sent(api, BOB)
        await _sql(database, "UPDATE reports SET created_at = now() - interval '61 minutes'")
        await _sent(api, ALICE)


async def test_filters_and_pages(database):
    async with _client(database) as (api, _app):
        ids = [
            (await _sent(api, ALICE, kind=kind))["id"] for kind in ("problem", "idea", "problem")
        ]
        await api.patch(
            f"/platform/reports/{ids[0]}", headers=ADMIN, json={"revision": 1, "status": "planned"}
        )

        async def listed(query: str) -> tuple[list[str], str | None]:
            answer = await api.get(f"/platform/reports?{query}", headers=ADMIN)
            assert answer.status_code == 200, answer.text
            return [r["id"] for r in answer.json()["reports"]], answer.json()["next"]

        assert await listed("") == ([ids[2], ids[1], ids[0]], None)
        assert await listed("status=new&kind=problem") == ([ids[2]], None)
        first, following = await listed("limit=2")
        assert first == [ids[2], ids[1]] and following
        assert await listed(f"limit=2&before={following}") == ([ids[0]], None)
        for bad in ("status=open", "kind=bug", "before=x", "limit=0"):
            assert (await api.get(f"/platform/reports?{bad}", headers=ADMIN)).status_code == 400
        mine = (await api.get("/reports?limit=1", headers=ALICE)).json()
        assert [r["id"] for r in mine["reports"]] == [ids[2]] and mine["next"]


def test_the_setting():
    assert settings_from_env({"AUTH_MODE": "local"}).report_retention_days == 90
    set_to = settings_from_env({"AUTH_MODE": "local", "REPORT_RETENTION_DAYS": "30"})
    assert set_to.report_retention_days == 30
    for bad in ("0", "-1", "1.5", "soon", "99999999"):
        with pytest.raises(ConfigError):
            settings_from_env({"AUTH_MODE": "local", "REPORT_RETENTION_DAYS": bad})
