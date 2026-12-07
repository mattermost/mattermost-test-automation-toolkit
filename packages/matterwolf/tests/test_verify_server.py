# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""/verify pr_server.py: which image a commit maps to, whether a running build is that image, and seeding an admin
that /verify can log in as without the onboarding overlay. The server is a small in-process fake of the four
Mattermost API calls seeding makes."""

import json

import pr_server
import pytest
from conftest import JsonHandler, http_server


def test_a_commit_maps_to_its_published_enterprise_image():
    assert pr_server.image_for("5E62CB15E58D1CD6") == "mattermostdevelopment/mattermost-enterprise-edition:5e62cb1"
    for bad in ("abc12", "master", "zzzzzzzz", ""):
        with pytest.raises(pr_server.InfraError, match="not a commit sha"):
            pr_server.image_for(bad)


def test_a_running_build_matches_only_its_own_image():
    image = "mattermostdevelopment/mattermost-enterprise-edition:5e62cb1"
    assert pr_server.build_matches("5e62cb15e58d1cd6fbbcdb862424b051f5a5e925", image)
    assert not pr_server.build_matches("3f535d172f4f8e9495798e3e1e60068835000a07", image)
    assert not pr_server.build_matches("", image)  # a server that reports no build is never trusted
    assert not pr_server.build_matches("5e62cb15e5", "mattermostdevelopment/mattermost-enterprise-edition:master")


class _Fake(JsonHandler):
    def do_POST(self):
        st, body = self.server.state, json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/v4/users":
            if len(body["password"]) < 2:
                return self._send(400, {"id": "model.user.is_valid.pwd.app_error"})
            if body["username"] in st["users"]:
                return self._send(400, {"id": "app.user.save.username_exists.app_error"})
            st["users"][body["username"]] = {"id": f"id-{body['username']}", "password": body["password"],
                                             "roles": "system_user" if st["users"] else "system_admin system_user"}
            return self._send(201, {"id": f"id-{body['username']}"})
        if self.path == "/api/v4/users/login":
            u = st["users"].get(body["login_id"])
            if not u or u["password"] != body["password"]:
                return self._send(401, {})
            return self._send(200, {"id": u["id"], "roles": u["roles"]},
                              headers={} if st.get("no_token") else {"Token": "tok"})
        if self.path == "/api/v4/teams":
            if body["name"] in st["teams"]:
                return self._send(400, {})
            st["teams"].add(body["name"])
            return self._send(201, {"id": "team"})
        if self.path == "/api/v4/teams/team/members":
            st["members"].add((body["team_id"], body["user_id"]))
            return self._send(201, body)
        self._send(404, {})

    def do_PUT(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.headers["Authorization"] == "Bearer tok"
        self.server.state["prefs"] += body
        self._send(200, {"status": "OK"})

    def do_GET(self):
        st = self.server.state
        if self.path == "/api/v4/teams/name/verify":
            return self._send(200, {"id": "team"}) if "verify" in st["teams"] else self._send(404, {})
        if self.path.startswith("/api/v4/users/username/"):
            uname = self.path.rsplit("/", 1)[-1]
            u = st["users"].get(uname)
            return self._send(200, {"id": u["id"], "username": uname}) if u else self._send(404, {})
        self._send(200, {"BuildHash": st["build"]})


@pytest.fixture
def fake():
    with http_server(_Fake, state={"users": {}, "teams": set(), "members": set(), "prefs": [], "build": "5e62cb15e5"}) as res:
        yield res


def test_seeding_makes_the_first_user_an_admin_and_turns_the_onboarding_overlay_off(fake):
    srv, url = fake
    pr_server.seed(url, "poster", "pw")
    assert srv.state["users"]["poster"]["roles"].startswith("system_admin") and "verify" in srv.state["teams"]
    assert srv.state["users"][pr_server.MEMBER_USER]["roles"] == "system_user"
    assert ("team", f"id-{pr_server.MEMBER_USER}") in srv.state["members"]
    by_user = {}
    for p in srv.state["prefs"]:
        by_user.setdefault(p["user_id"], {})[(p["category"], p["name"])] = p["value"]
    assert set(by_user) == {"id-poster", f"id-{pr_server.MEMBER_USER}"}
    for uid in by_user:
        assert by_user[uid][("onboarding_task_list", "onboarding_task_list_show")] == "false"
    pr_server.seed(url, "poster", "pw")  # a reused server: users and team exist already, seeding still succeeds


def test_seeding_refuses_a_user_that_is_not_an_admin(fake):
    _, url = fake
    pr_server.seed(url, "someone", "pw")  # first user: admin
    with pytest.raises(pr_server.InfraError, match="not a system admin"):
        pr_server.seed(url, "poster", "pw")


def test_the_running_build_is_read_from_the_server_and_none_when_nothing_answers(fake):
    _, url = fake
    assert pr_server.running_build(url) == "5e62cb15e5"
    assert pr_server.running_build("http://127.0.0.1:9") is None


def test_up_checks_credentials_and_the_e2e_dir_before_touching_any_server(tmp_path, monkeypatch):
    monkeypatch.setattr(pr_server, "make", lambda *a: pytest.fail("started a stack"))
    image = "mattermostdevelopment/mattermost-enterprise-edition:5e62cb1"
    monkeypatch.delenv("VERIFY_USER", raising=False)
    with pytest.raises(pr_server.InfraError, match="VERIFY_USER"):
        pr_server.up(image, tmp_path)
    monkeypatch.setenv("VERIFY_USER", "poster")
    monkeypatch.setenv("VERIFY_PASSWORD", "pw")
    with pytest.raises(pr_server.InfraError, match="not the mattermost repo's e2e-tests dir"):
        pr_server.up(image, tmp_path)


def test_up_replaces_a_server_running_another_build_and_never_seeds_the_wrong_one(tmp_path, monkeypatch, fake):
    srv, url = fake
    (tmp_path / ".ci").mkdir()
    (tmp_path / ".ci" / "server.generate.sh").write_text("")
    monkeypatch.setenv("VERIFY_USER", "poster")
    monkeypatch.setenv("VERIFY_PASSWORD", "pw")
    monkeypatch.setattr(pr_server, "SERVER_URL", url)
    calls = []

    def make(e2e, target, image):
        calls.append(target)
        if target == "start-server":
            srv.state["build"] = image.rsplit(":", 1)[-1] + "aaa"

    monkeypatch.setattr(pr_server, "make", make)
    pr_server.up("mattermostdevelopment/mattermost-enterprise-edition:3f535d1", tmp_path)
    assert calls == ["stop-server", "start-server"] and "poster" in srv.state["users"]
    calls.clear()
    pr_server.up("mattermostdevelopment/mattermost-enterprise-edition:3f535d1", tmp_path)
    assert calls == []  # already on that build: no restart

    monkeypatch.setattr(pr_server, "make", lambda *a: None)  # a start that leaves the old build running
    monkeypatch.setattr(pr_server, "seed", lambda *a: pytest.fail("seed() must not be called on build mismatch"))
    with pytest.raises(pr_server.InfraError, match="expected"):
        pr_server.up("mattermostdevelopment/mattermost-enterprise-edition:5e62cb1", tmp_path)


def test_e2e_option_is_taken_out_of_the_arguments(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(pr_server, "up", lambda image, e2e: seen.update(image=image, e2e=e2e))
    pr_server.main(["up", "--e2e", str(tmp_path), "img:abcdef1"])
    assert seen == {"image": "img:abcdef1", "e2e": tmp_path}
    with pytest.raises(SystemExit):
        pr_server.main(["up"])


def test_seeding_reports_why_a_user_could_not_be_made_instead_of_blaming_a_reused_server(fake):
    _, url = fake
    with pytest.raises(pr_server.InfraError, match=r"HTTP 400 model\.user\.is_valid\.pwd\.app_error"):
        pr_server.seed(url, "poster", "x")  # rejected by the password policy, not because the user exists


def test_seeding_refuses_a_login_without_a_session_token(fake):
    srv, url = fake
    srv.state["no_token"] = True
    with pytest.raises(pr_server.InfraError, match="no session token"):
        pr_server.seed(url, "poster", "pw")


def test_a_missing_tool_is_an_infra_error_not_a_traceback(monkeypatch, capsys):
    monkeypatch.setenv("PATH", "/nonexistent")
    with pytest.raises(SystemExit) as e:
        pr_server.run_cli(["images", "40094"])
    assert e.value.code == 2 and capsys.readouterr().out.startswith("INFRA_ERROR")


def test_up_leaves_e2e_dir_clean_and_down_validates_e2e(tmp_path, monkeypatch, fake):
    _, url = fake
    e2e = tmp_path / "e2e-tests"
    (e2e / ".ci").mkdir(parents=True)
    (e2e / ".ci" / "server.generate.sh").write_text("")
    monkeypatch.setenv("VERIFY_USER", "poster")
    monkeypatch.setenv("VERIFY_PASSWORD", "pw")
    monkeypatch.setattr(pr_server, "SERVER_URL", url)
    calls = []
    monkeypatch.setattr(pr_server, "make", lambda d, t, img: calls.append((d, t)))
    pr_server.up("mattermostdevelopment/mattermost-enterprise-edition:5e62cb1", e2e)
    assert not (e2e / ".pr_server.lock").exists()  # lock lives in tempdir, never in the repo
    pr_server.down(e2e)
    assert calls == [(e2e, "stop-server")]
    with pytest.raises(pr_server.InfraError, match="not the mattermost repo's e2e-tests dir"):
        pr_server.down(tmp_path / "empty")
    monkeypatch.delenv("MM_E2E_DIR", raising=False)
    assert pr_server.default_e2e(tmp_path) == e2e
    with pytest.raises(SystemExit):
        pr_server.main(["down", "--e2e"])


def test_pr_images_supports_release_ranges(monkeypatch):
    calls = []

    def fake_gh(path: str):
        calls.append(path)
        if "/compare/" in path:
            return {"merge_base_commit": {"sha": "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}
        if "/commits/" in path:
            return {"sha": "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
        raise AssertionError(path)

    monkeypatch.setattr(pr_server, "gh_json", fake_gh)
    imgs = pr_server.pr_images("release-12.0.0-rc1...release-12.1.0-rc3")
    assert imgs == {"head": f"{pr_server.IMAGE_REPO}:2222222", "base": f"{pr_server.IMAGE_REPO}:1111111"}
    assert any("release-12.0.0-rc1...release-12.1.0-rc3" in c for c in calls)


def test_seed_raises_infra_error_on_team_lookup_failure():
    class Handler(JsonHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if self.path == "/api/v4/users":
                self._send(201, {"id": "u1"})
            elif self.path == "/api/v4/users/login":
                self._send(200, {"id": "u1", "roles": "system_admin"}, headers={"Token": "tok"})
            elif self.path == "/api/v4/teams":
                self._send(400, "{}")

        def do_GET(self):
            self._send(500, "{}")

    with http_server(Handler) as (_, url), pytest.raises(pr_server.InfraError, match="looking up team verify: HTTP 500"):
        pr_server.seed(url, "poster", "pw")


def test_images_pull_failure_raises_infra_error(monkeypatch):
    monkeypatch.setattr(pr_server, "pr_images", lambda _pr: {"head": "r:aaa", "base": "r:bbb"})
    monkeypatch.setattr(pr_server, "published", lambda img: True)  # base is published: no ancestor walk
    monkeypatch.setattr(pr_server, "pull", lambda img: "manifest unknown" if img == "r:aaa" else None)
    with pytest.raises(pr_server.InfraError, match="image pull failed"):
        pr_server.main(["images", "40100", "--pull"])
    with pytest.raises(SystemExit) as exc:
        pr_server.run_cli(["images", "40100", "--pull"])
    assert exc.value.code == 2


def test_wp4_pair_up_down_fixes_slot_ports_network_pr_len_password_127_and_default_branch(monkeypatch):
    # 1. >=7-digit PR number treated as PR (not SHA); default branch resolved dynamically
    gh_calls: list[str] = []

    def fake_gh(path: str):
        gh_calls.append(path)
        if path == f"repos/{pr_server.REPO}":
            return {"default_branch": "main"}
        if path == f"repos/{pr_server.REPO}/pulls/1234567":
            return {"head": {"sha": "a" * 40}, "base": {"sha": "b" * 40}}
        if "/compare/" in path:
            return {"merge_base_commit": {"sha": "c" * 40}}
        raise AssertionError(path)

    monkeypatch.setattr(pr_server, "gh_json", fake_gh)
    monkeypatch.setattr(pr_server, "published", lambda _img: True)
    imgs, sub = pr_server.resolve_pair_images("1234567", "master")
    assert sub is None
    assert imgs == {"head": f"{pr_server.IMAGE_REPO}:aaaaaaa", "base": f"{pr_server.IMAGE_REPO}:main"}

    # 2. pair_up uses --slot/--head-port/--base-port, 127.0.0.1 consistently, VERIFY_MEMBER_PASSWORD, and pair_down removes network
    docker_cmds: list[list[str]] = []
    pinged: list[tuple[str, int, str]] = []
    seeded: list[tuple[str, str, str]] = []
    monkeypatch.setenv("VERIFY_USER", "admin")
    monkeypatch.setenv("VERIFY_PASSWORD", "secretpw")
    monkeypatch.setattr(pr_server, "resolve_pair_images", lambda _t, _b: ({"head": "h:1", "base": "b:1"}, None))
    monkeypatch.setattr(pr_server, "pull", lambda _img: None)
    monkeypatch.setattr(pr_server, "docker", lambda *a: docker_cmds.append(list(a)) or type("P", (), {"returncode": 0, "stderr": "", "stdout": ""})())
    monkeypatch.setattr(pr_server, "wait_ping", lambda side, port, slot="mwv": pinged.append((side, port, slot)))
    monkeypatch.setattr(pr_server, "seed", lambda url, user, pw, *rest: seeded.append((url, user, pw)))

    out = pr_server.pair_up("40163", slot="s1", ports={"head": 18068, "base": 18067})
    assert out["VERIFY_BASE_URL"] == "http://127.0.0.1:18068"
    assert out["VERIFY_COMPARE_URL"] == "http://127.0.0.1:18067"
    assert out["VERIFY_MEMBER_PASSWORD"] == "secretpw"
    assert out["slot"] == "s1"
    assert any(c == ["network", "rm", "s1"] for c in docker_cmds)
    assert any(c == ["network", "create", "s1"] for c in docker_cmds)
    assert any("127.0.0.1:18068:8065" in c and "MM_SERVICESETTINGS_SITEURL=http://127.0.0.1:18068" in c for c in docker_cmds)
    assert pinged == [("head", 18068, "s1"), ("base", 18067, "s1")]
    assert seeded == [("http://127.0.0.1:18068", "admin", "secretpw"), ("http://127.0.0.1:18067", "admin", "secretpw")]

    docker_cmds.clear()
    pr_server.pair_down("s1")
    assert ["rm", "-f", "-v", "s1-head", "s1-base", "s1-pg-head", "s1-pg-base"] in docker_cmds
    assert ["network", "rm", "s1"] in docker_cmds
