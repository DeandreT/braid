"""Run with Python 3 and PostgreSQL 16 (including pg_trgm) on PATH; TMPDIR controls scratch."""
import os
from pathlib import Path
import secrets
import shlex
import shutil
import subprocess
import tempfile


PROVISIONING = Path(__file__).resolve().parents[1] / "provision-database.sh"
REVOKE = "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA braid_search_extensions FROM PUBLIC;"


def check_warning_case(psql, provisioning):
    # Exercise the actual provisioning statements between the revoke and role cleanup.
    _, revoke, after_revoke = provisioning.partition(REVOKE)
    check, role_cleanup, _ = after_revoke.partition("\nSET ROLE braid_provisioner;")
    assert revoke and role_cleanup and "COMMIT;" not in check

    # The test runs the cleanup as the schema owner, who can see the routines
    # but cannot revoke PUBLIC EXECUTE from the bootstrap-owned functions.
    failed = psql("""
        BEGIN;
        CREATE ROLE braid_migrator NOLOGIN;
        CREATE ROLE braid_acl_fixture LOGIN;
        ALTER DATABASE postgres OWNER TO braid_migrator;
        SET ROLE braid_migrator;
        CREATE SCHEMA braid_search_extensions AUTHORIZATION braid_migrator;
        CREATE EXTENSION pg_trgm WITH SCHEMA braid_search_extensions;
        REVOKE ALL ON SCHEMA braid_search_extensions FROM PUBLIC;
        """ + revoke + check + "\nCOMMIT;\n")
    assert "01006: no privileges could be revoked" in failed.stderr, failed.stderr
    assert failed.returncode == 3, failed
    assert "42501: Catalog search requires DBA-provisioned private pg_trgm" in failed.stderr, failed.stderr

    remaining = psql("""
        SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('braid_migrator','braid_acl_fixture')),
               to_regnamespace('braid_search_extensions') IS NULL,
               NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm');
        """)
    remaining.check_returncode()
    assert remaining.stdout.strip() == "t|t|t", remaining.stdout


def run(provisioning):
    root = Path(tempfile.mkdtemp(prefix="braid-pg-acl-")).resolve()
    data = root / "data"
    env = {name: os.environ[name] for name in ("PATH", "LD_LIBRARY_PATH") if name in os.environ}
    env.update(LC_ALL="C", PGHOST=str(root), PGUSER="fixture_bootstrap", PGPASSWORD=secrets.token_hex(24))

    def psql(sql):
        return subprocess.run(["psql", "-XqAtw", "--dbname=postgres", "--set=ON_ERROR_STOP=1",
                               "--set=VERBOSITY=verbose"], input=sql, env=env, text=True,
                              capture_output=True, timeout=60)

    try:
        password = root / "password"
        password.touch(mode=0o600)
        password.write_text(env["PGPASSWORD"] + "\n", encoding="utf-8")
        subprocess.run(["initdb", "-D", str(data), "-U", env["PGUSER"], "--pwfile", str(password),
                        "--auth=scram-sha-256", "--locale=C", "--encoding=UTF8", "--no-sync"],
                       env=env, check=True, stdout=subprocess.DEVNULL, timeout=120)
        password.unlink()
        options = f"-F -h '' -k {shlex.quote(str(root))} -c unix_socket_permissions=0700 -c jit=off"
        subprocess.run(["pg_ctl", "-D", str(data), "-l", str(root / "server.log"), "-o", options,
                        "-w", "-t", "70", "start"], env=env, check=True, timeout=90)
        version = psql("SELECT current_setting('server_version_num')::int / 10000;\n")
        version.check_returncode()
        assert version.stdout.strip() == "16", "PostgreSQL 16 is required for this regression check"
        check_warning_case(psql, provisioning)
    finally:
        if (data / "postmaster.pid").is_file():
            subprocess.run(["pg_ctl", "-D", str(data), "-m", "fast", "-w", "-t", "70", "stop"],
                           env=env, check=True, timeout=90)
        shutil.rmtree(root)


if __name__ == "__main__":
    run(PROVISIONING.read_text(encoding="utf-8"))
    print("Provisioning rolls back roles and pg_trgm when REVOKE only warns.")
