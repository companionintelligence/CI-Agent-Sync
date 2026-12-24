#!/usr/bin/env python3
"""Exercise recovery from an installed native archive, desktop app, or loaded OCI image."""
import argparse
from contextlib import contextmanager, suppress
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import secrets
import shutil
import signal
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


CONFIGS = (
    ".codex/config.toml",
    ".claude/settings.json",
    ".claude.json",
    ".config/opencode/opencode.jsonc",
)
SECRET = "-".join(("fixture", "secret", "419251"))
LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
# Added to the test copy of the app, so the test can see what its window asks the console for.
REQUEST_LOG = """import http from "node:http";
import { appendFileSync } from "node:fs";
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (name, request, ...rest) {
  if (name === "request") appendFileSync(LOG_FILE, JSON.stringify([request.url, request.headers["user-agent"] ?? ""]) + "\\n");
  return emit.call(this, name, request, ...rest);
};
"""


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data))


def setup(source_home, source_project, logical_project):
    write(source_home / CONFIGS[0], 'model = "fixture-model"\n[mcp_servers.recovery_codex]\ncommand = "/bin/true"\n')
    write(source_home / ".codex/auth.json", {"token": SECRET})
    write(source_home / CONFIGS[1], {"theme": "dark", "env": {"TOKEN": "${FIXTURE_TOKEN}", "RAW_TOKEN": SECRET}})
    write(source_home / CONFIGS[2], {"oauthAccount": {"token": SECRET}, "mcpServers": {"recovery_claude": {"command": "/bin/true"}}})
    write(source_home / CONFIGS[3], '{ "mcp": { "recovery_open": { "type": "local", "command": ["/bin/true"], }, }, }')
    write(source_project / ".mcp.json", {"mcpServers": {"project": {"command": "/bin/true", "args": [str(logical_project / "docs")]}}})


def assert_snapshot(snapshot):
    manifest = json.loads((snapshot / "manifest.json").read_text())
    files = [file for file in manifest["files"] if file["status"] == "copied-redacted"]
    assert len(files) == 5, manifest
    assert snapshot.stat().st_mode & 0o777 == 0o700
    for entry in files:
        file = snapshot / entry["path"]
        assert file.stat().st_mode & 0o777 == 0o600
        content = file.read_bytes()
        assert SECRET.encode() not in content
        assert hashlib.sha256(content).hexdigest() == entry["sha256"]


def assert_restored(home, project, logical_project):
    config = [(home / path).read_text() for path in CONFIGS]
    assert "recovery_codex" in config[0]
    assert json.loads(config[1])["env"] == {"TOKEN": "${FIXTURE_TOKEN}"}
    assert set(json.loads(config[2])) == {"mcpServers"}
    assert "recovery_claude" in json.loads(config[2])["mcpServers"]
    assert "recovery_open" in json.loads(config[3])["mcp"]
    assert not (home / ".codex/auth.json").exists()
    project_mcp = json.loads((project / ".mcp.json").read_text())
    assert project_mcp["mcpServers"]["project"]["args"] == [str(logical_project / "docs")]


def run(args, *, env=None, cwd=None, timeout=120):
    result = subprocess.run(args, env=env, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{args[0]} exited {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result.stdout


def clean_env(home, work):
    return {"HOME": str(home), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "CI_ROOT": str(work)}


def native(root, work):
    source, destination = work / "source", work / "destination"
    source_project, destination_project = source / "project", destination / "project"
    setup(source, source_project, source_project)
    destination_project.mkdir(parents=True)
    env = clean_env(source, source_project)
    assert shutil.which("node", path=env["PATH"]) is None, "System Node is visible to the test."
    cli = root / "bin/agentctl"
    snapshot = work / "snapshot"
    result = json.loads(run([cli, "backup", "--repo", source_project, "--output", snapshot, "--json"], env=env, cwd=work))
    assert not result["partial"]
    assert_snapshot(snapshot)
    env = clean_env(destination, destination_project)
    args = [cli, "restore", snapshot, "--repo", destination_project, "--json"]
    plan = json.loads(run(args, env=env, cwd=work))
    assert not (destination / CONFIGS[0]).exists()
    assert json.loads(run([*args, "--apply", "--expect", plan["base"]], env=env, cwd=work))["applied"] == 5
    assert_restored(destination, destination_project, destination_project)
    assert json.loads(run([*args, "--apply"], env=env, cwd=work))["applied"] == 0
    run([root / "bin/agent-atlas", "--check"], env=env, cwd=work)
    print("Native archive: five files restored, zero changes on retry. Bundled Atlas assets passed.")


def http(url, path, token=None, payload=None):
    headers = {} if token is None else {"X-Agent-Atlas-Token": token, "Origin": url}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps({**payload, "confirm": True}).encode()
    with urlopen(Request(url + path, headers=headers, data=data), timeout=15) as response:
        text = response.read().decode()
        return json.loads(text) if "application/json" in response.headers.get("Content-Type", "") else text


def listening_port(app, engine):
    children = subprocess.run(["/usr/bin/pgrep", "-P", str(app.pid)], capture_output=True, text=True).stdout.split()
    for child in children:
        command = run(["/bin/ps", "-p", child, "-o", "command="]).strip()
        if not command.startswith(str(engine) + " "):
            continue
        ports = subprocess.run(
            ["/usr/sbin/lsof", "-nP", "-a", "-p", child, "-iTCP", "-sTCP:LISTEN", "-Fn"],
            capture_output=True, text=True,
        ).stdout
        match = re.search(r"^n127\.0\.0\.1:(\d+)$", ports, re.MULTILINE)
        if match:
            return match[1]
    return None


def forget(identifier, copy):
    """Remove what running the test copy left in the real account. Only this test used the identifier."""
    subprocess.run(["/usr/bin/defaults", "delete", identifier], capture_output=True)
    library = Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library"
    for name in (f"Preferences/{identifier}.plist", f"Caches/{identifier}", f"WebKit/{identifier}",
                 f"HTTPStorages/{identifier}", f"HTTPStorages/{identifier}.binarycookies",
                 f"Saved Application State/{identifier}.savedState", f"Application Support/{identifier}"):
        left = library / name
        if left.is_dir():
            shutil.rmtree(left)
        else:
            left.unlink(missing_ok=True)
    subprocess.run([LSREGISTER, "-u", str(copy)], capture_output=True)


@contextmanager
def test_copy(app, work):
    """A copy of the installed app with a bundle identifier of its own, and a log of its requests."""
    copy = work / app.name
    run(["/usr/bin/ditto", app, copy])
    identifier = f"computer.ci.app.agentsync.smoke-{secrets.token_hex(6)}"
    plist = copy / "Contents/Info.plist"
    info = plistlib.loads(plist.read_bytes())
    info["CFBundleIdentifier"] = identifier
    plist.write_bytes(plistlib.dumps(info))
    dist = copy / "Contents/Resources/engine/lib/agent-sync/dist"
    requests = work / "requests.jsonl"
    write(dist / "smoke-request-log.mjs", REQUEST_LOG.replace("LOG_FILE", json.dumps(str(requests))))
    entry = dist / "cli.js"
    lines = entry.read_text().split("\n")
    lines.insert(1 if lines[0].startswith("#!") else 0, 'import "./smoke-request-log.mjs";')
    entry.write_text("\n".join(lines))
    run(["/usr/bin/codesign", "--force", "--sign", "-", copy])
    try:
        yield copy, requests
    finally:
        forget(identifier, copy)


def window_ran_console(requests):
    """True once the window has called the console's API, which only the console's script does."""
    for _ in range(240):
        for line in requests.read_text().splitlines() if requests.exists() else []:
            path, agent = json.loads(line)
            if path.startswith("/api/") and "AppleWebKit" in agent:
                return True
        time.sleep(0.25)
    return False


@contextmanager
def launch_app(root, home, work, requests):
    engine = root / "Contents/Resources/engine/runtime/bin/node"
    executable = root / "Contents/MacOS/ci-agent-sync"
    # CFFIXED_USER_HOME sends the window's web data to the test home too.
    env = {**clean_env(home, work), "CFFIXED_USER_HOME": str(home)}
    assert shutil.which("node", path=env["PATH"]) is None
    requests.unlink(missing_ok=True)
    url = None
    with tempfile.TemporaryFile() as log:
        app = subprocess.Popen([executable], env=env, cwd=work, stdout=log, stderr=log)
        try:
            for _ in range(100):
                if app.poll() is not None:
                    break
                with suppress(RuntimeError, OSError):
                    port = listening_port(app, engine)
                    if port:
                        url = f"http://127.0.0.1:{port}"
                        if http(url, "/healthz")["ok"]:
                            break
                time.sleep(0.35)
            else:
                url = None
            if not url:
                log.seek(0)
                raise RuntimeError(f"Bundled app did not start its own runtime.\n{log.read().decode(errors='replace')}")
            runtime = http(url, "/api/console/runtime")
            assert runtime["desktop"] and runtime["node"] == run([engine, "--version"]).strip(), runtime
            page = http(url, "/")
            token = re.search(r'name="agent-atlas-token" content="([^"]+)"', page)
            assert token
            assert window_ran_console(requests), "The app's window did not run the console."
            yield url, token[1]
        finally:
            if app.poll() is None:
                app.send_signal(signal.SIGTERM)
                try:
                    app.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    app.kill()
                    app.wait(timeout=5)
            if url:
                for _ in range(20):
                    try:
                        http(url, "/healthz")
                    except OSError:
                        break
                    time.sleep(0.25)
                else:
                    raise RuntimeError("The desktop engine kept listening after the app exited.")


def desktop(app, work):
    source, destination = work / "source", work / "destination"
    source_project, destination_project = source / "project", destination / "project"
    setup(source, source_project, source_project)
    destination_project.mkdir(parents=True)
    # The app asks the login shell where state goes, as a terminal would.
    write(source / ".zshenv", 'export XDG_STATE_HOME="$HOME/xdg-state"\n')
    with test_copy(app, work) as (root, requests):
        engine = root / "Contents/Resources/engine"
        for script in ("web/app.js", "web/console/console.js"):
            run([engine / "runtime/bin/node", "--check", engine / "lib/agent-sync" / script])
        with launch_app(root, source, work, requests) as (url, token):
            answer = http(url, "/api/action/backup", token, {"repo": str(source_project)})
            assert answer["status"] == "ok", answer
            snapshot = Path(answer["data"]["output"])
            assert snapshot.parent == source / "xdg-state/ci-agent-sync/backups", f"The app did not use the shell's XDG_STATE_HOME: {snapshot}"
            assert_snapshot(snapshot)
        # Atlas restores only snapshots in its own backups folder, so the snapshot is copied there.
        saved = destination / ".local/state/ci-agent-sync/backups" / snapshot.name
        shutil.copytree(snapshot, saved)
        with launch_app(root, destination, work, requests) as (url, token):
            outside = urlencode({"repo": str(destination_project), "snapshot": str(snapshot)})
            try:
                http(url, "/api/recovery/restore-plan?" + outside, token)
                raise AssertionError("Atlas previewed a snapshot outside its backups folder.")
            except HTTPError as error:
                assert error.code == 400, error
            request = {"repo": str(destination_project), "snapshot": str(saved)}
            path = "/api/recovery/restore-plan?" + urlencode(request)
            plan = http(url, path, token)
            assert not (destination / CONFIGS[0]).exists()
            result = http(url, "/api/action/restore", token, {**request, "base": plan["base"]})
            assert result["data"]["applied"] == 5, result
            assert_restored(destination, destination_project, destination_project)
            again = http(url, path, token)
            assert http(url, "/api/action/restore", token, {**request, "base": again["base"]})["data"]["applied"] == 0
    print("Installed desktop app: bundled Node used, the window ran the console, five files restored through Atlas, zero changes on retry. Engine exited with the app.")


def container(image, work, platform):
    source, destination = work / "source", work / "destination"
    source_home, destination_home = source / "home", destination / "home"
    source_project, destination_project = source / "project-before", destination / "project-after"
    data = Path("/data")
    setup(source_home, source_project, data / source_project.name)
    destination_home.mkdir(parents=True)
    destination_project.mkdir()

    # Only root can give files away. Anyone else runs the container as themselves instead.
    root_user = os.geteuid() == 0

    def give_container_access(path):
        if root_user:
            for item in [path, *path.rglob("*")]:
                os.chown(item, 1000, 1000)

    def invoke(root, *args):
        command = [
            "docker", "run", "--rm", "--platform", platform, "--network", "none", "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            *([] if root_user else ["--user", f"{os.getuid()}:{os.getgid()}"]),
            "--mount", f"type=bind,src={root},dst=/data", image,
        ]
        return json.loads(run([*command, *args, "--json"]))

    give_container_access(source)
    backup = invoke(source, "backup", "--repo", str(data / source_project.name))
    assert not backup["partial"]
    snapshot = source / Path(backup["output"]).relative_to(data)
    assert_snapshot(snapshot)
    # This is a new invocation with a different data directory. The first container is gone.
    imported = destination / "imported"
    shutil.copytree(snapshot, imported)
    give_container_access(destination)
    args = ["restore", str(data / "imported"), "--repo", str(data / destination_project.name)]
    plan = invoke(destination, *args)
    assert not (destination_home / CONFIGS[0]).exists()
    assert invoke(destination, *args, "--apply", "--expect", plan["base"])["applied"] == 5
    assert_restored(destination_home, destination_project, data / destination_project.name)
    assert invoke(destination, *args, "--apply")["applied"] == 0
    print(f"OCI image ({platform}): five files restored across fresh containers, zero changes on retry. Read-only root and networking disabled.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("format", choices=["native", "desktop", "container"])
    parser.add_argument("install", help="Installed bundle/app directory or a loaded Docker image tag")
    parser.add_argument("--platform", default="linux/arm64", help="Platform to run for the container verification")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="agent-sync-installed-") as folder:
        work = Path(folder).resolve()
        if args.format == "container":
            container(args.install, work, args.platform)
        else:
            install = Path(args.install).resolve()
            {"native": native, "desktop": desktop}[args.format](install, work)


if __name__ == "__main__":
    main()
