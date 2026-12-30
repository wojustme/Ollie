#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["asyncssh==2.25.0", "cryptography==50.0.2"]
# ///
"""Exercise system OpenSSH, the Rust helper, Git and offline agent fixtures.

Run `uv run scripts/check-ssh.py` on macOS or Linux. The test has its own
loopback server, ephemeral keys and temporary SSH, agent and Git settings.
"""
import asyncio
import json
import os
from pathlib import Path
import platform
import shlex
import shutil
import subprocess
import sys
import tempfile

import asyncssh

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
DEBUG = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve() / "debug"
LINUX = (platform.system(), platform.machine()) == ("Linux", "x86_64")


def executable(path, body):
    path.write_text("#!/bin/sh\nset -eu\n" + body + "\n")
    path.chmod(0o700)


def setup(temp):
    user = temp / "remote"
    bins = user / "bin"
    bins.mkdir(parents=True)
    shutil.copy(ROOT / "crates/ollie-remote/tests/fixtures/codex.py", bins / "codex")
    (bins / "codex").chmod(0o700)
    for name in ("claude", "agy", "dsh"):
        shutil.copy(ROOT / "crates/ollie-remote/tests/fixtures/agent.py", bins / name)
        (bins / name).chmod(0o700)
    (bins / "python3").symlink_to(sys.executable)
    if not LINUX:
        # On a developer Mac we run the native binary and stub only uname.
        # CI starts with no helper and exercises installation on Linux.
        ver_dir = user / ".ollie" / "remote" / VERSION
        ver_dir.mkdir(parents=True)
        agent = ver_dir / "ollie-agent"
        helper = ver_dir / "ollie-remote"
        shutil.copy(DEBUG / "ollie-agent", agent)
        os.link(agent, helper)
        executable(bins / "uname", """case "$1" in
-s) echo Linux ;;
-m) echo x86_64 ;;
*) exit 1 ;;
esac""")
    env = {"PATH": f"{bins}:/usr/bin:/bin", "HOME": str(user), "USER": "ollie",
           "GIT_CONFIG_NOSYSTEM": "1", "LANG": "C"}
    repo = user / "example repo"
    repo.mkdir()

    def git(*args):
        subprocess.run(["git", *args], check=True, cwd=repo, env=env)

    git("init", "-q", "-b", "main")
    (repo / "README").write_text("SSH integration test\n")
    git("add", "README")
    git("-c", "user.name=Ollie", "-c", "user.email=test@example.invalid",
        "commit", "-qm", "Initial commit")
    git("branch", "integration", "main")
    return user, env, repo


async def run(temp):
    if not LINUX:
        return await run_ssh(temp, None)

    # The helper checks Linux /proc for its reverse listener. Terminate the
    # tunnel here on loopback, without resolving or contacting chatgpt.com.
    tunneled = False

    async def upstream(reader, writer):
        nonlocal tunneled
        try:
            async with asyncio.timeout(5):
                request = await reader.readline()
                if not request:  # The engine probes TCP availability first.
                    return
                # Reject extra headers, including the temporary proxy credentials.
                if (request != b"CONNECT chatgpt.com:443 HTTP/1.1\r\n" or
                        await reader.readuntil(b"\r\n\r\n") != b"Host: chatgpt.com:443\r\n\r\n"):
                    return
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
                if await reader.readline() == b"ollie-ping\n":
                    writer.write(b"ollie-pong\n")
                    await writer.drain()
                    tunneled = True
        finally:
            writer.close()
            await writer.wait_closed()

    async with await asyncio.start_server(upstream, "127.0.0.1", 0) as proxy:
        await run_ssh(temp, proxy.sockets[0].getsockname()[1])
    if not tunneled:
        raise RuntimeError("Codex never reached the test proxy through SSH")


async def run_ssh(temp, proxy_port):
    user, env, repo = setup(temp)
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    client_key = asyncssh.generate_private_key("ssh-ed25519")
    client_key.write_private_key(temp / "identity")
    (temp / "identity").chmod(0o600)

    # The engine creates this file only after seeing a real approval card.
    # Drop the socket without delivering an answer or cancellation receipt.
    drop = temp / "drop-approval"
    connections = set()

    class Server(asyncssh.SSHServer):
        def connection_made(self, conn):
            self.conn = conn
            connections.add(conn)

        def connection_lost(self, exc):
            connections.discard(self.conn)

        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, key):
            return username == "ollie" and key == client_key.convert_to_public()

        def server_requested(self, listen_host, listen_port):
            return proxy_port is not None and listen_host == "127.0.0.1" and listen_port == 0

    async def session(process):
        command = process.command or ""
        if not command.startswith("exec sh -c 'set -eu") or "ollie-agent" not in command:
            process.exit(1)
            return
        child = await asyncio.create_subprocess_exec(
            "/bin/sh", "-c", command, env=env, cwd=user, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            await process.redirect(child.stdin, child.stdout, child.stderr)
            process.exit(await child.wait())
            await process.wait_closed()
        finally:
            if child.returncode is None:
                child.kill()
                await child.wait()

    async with await asyncssh.create_server(
        Server, "127.0.0.1", 0, server_host_keys=[host_key], process_factory=session,
        encoding=None, config=None
    ) as server:
        config = temp / "ssh_config"
        config.write_text(f"""Host isolated
  HostName 127.0.0.1
  User ollie
  Port {server.get_port()}
  IdentityFile "{temp}/identity"
  IdentitiesOnly yes
  IdentityAgent none
  UserKnownHostsFile "{temp}/known_hosts"
  GlobalKnownHostsFile "{temp}/global_known_hosts"
""")
        wrapper = temp / "ssh"
        executable(wrapper, f'exec /usr/bin/ssh -F {shlex.quote(str(config))} "$@"')
        test_env = dict(os.environ, OLLIE_SSH_BIN=str(wrapper),
                        OLLIE_SSH_AUTH_BIN=str(DEBUG / "examples/ssh-auth"),
                        OLLIE_SSH_E2E="1", OLLIE_SSH_TEST_ALIAS="isolated",
                        OLLIE_SSH_TEST_DROP=str(drop), OLLIE_SSH_TEST_REPO=str(repo),
                        OLLIE_SSH_TEST_FP=host_key.get_fingerprint("sha256"))
        if proxy_port is not None:
            test_env["OLLIE_SSH_TEST_PROXY_PORT"] = str(proxy_port)
        else:
            test_env.pop("OLLIE_SSH_TEST_PROXY_PORT", None)
        test = await asyncio.create_subprocess_exec(
            "cargo", "test", "--locked", "-p", "ollie-engine", "--lib",
            "tests::remote_codex_over_ssh", "--", "--ignored", "--nocapture",
            cwd=ROOT, env=test_env)
        while test.returncode is None and not drop.exists():
            await asyncio.sleep(0.05)
        if drop.exists():
            for connection in tuple(connections):
                connection.abort()
        if await test.wait():
            raise SystemExit(1)
        if not (temp / "known_hosts").is_file():
            raise RuntimeError("The test never trusted the local SSH server")
        if (repo / "result.txt").exists():
            raise RuntimeError("The test modified the original checkout")
        landed = subprocess.check_output(
            ["git", "show", "refs/heads/integration:result.txt"], cwd=repo, env=env)
        if landed.strip() != b"approved":
            raise RuntimeError("Unexpected result on integration branch")


if __name__ == "__main__":
    os.chdir(ROOT)
    for key in (
        "OLLIE_LINUX_HELPER",
        "OLLIE_BUNDLE_LINUX_HELPER",
        "OLLIE_LINUX_X64_AGENT",
        "OLLIE_BUNDLE_LINUX_X64_AGENT",
    ):
        os.environ.pop(key, None)
    subprocess.run(["cargo", "build", "--locked", "-p", "ollie-remote", "--bin", "ollie-agent"],
                   check=True)
    if LINUX:
        os.environ["OLLIE_BUNDLE_LINUX_X64_AGENT"] = str(DEBUG / "ollie-agent")
    subprocess.run(["cargo", "build", "--locked", "-p", "ollie-engine", "--example", "ssh-auth"],
                   check=True)
    with tempfile.TemporaryDirectory(prefix="ollie-ssh-") as directory:
        asyncio.run(run(Path(directory).resolve()))
