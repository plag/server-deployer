"""Add one include to the existing HTTPS site, never regenerate it."""
import datetime
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

CONFIG = Path('/etc/surf-deployer/current/vk-deploy-config.json')
SITE = Path('/etc/nginx/sites-enabled/default')
SNIPPET = Path('/etc/nginx/snippets/surf-deployer.conf')
INCLUDE = f'include {SNIPPET};'
BACKUPS = Path('/var/backups/surf-deployer')


def patched(original):
    # Restrict automatic editing to the known, single-server layout.
    active = re.sub(r'#[^\n]*', '', original)
    if len(re.findall(r'(?m)^\s*server\s*\{', active)) != 1:
        raise ValueError('Expected one server block')
    if not re.search(r'(?m)^\s*listen\s+443(?:\s|;)', active):
        raise ValueError('Expected an existing HTTPS listener')
    if not re.search(r'(?m)^\s*alias\s+/var/www/html/builds/;', active):
        raise ValueError('Missing legacy archive alias')
    if re.search(r'(?m)^\s*location\b[^{]*surf-deployer', active):
        raise ValueError('Conflicting API location')
    if active.count(INCLUDE) == 1:
        return original
    if str(SNIPPET) in active:
        raise ValueError('Ambiguous include')
    anchors = list(re.finditer(r'(?m)^[ \t]*location\s+\^~\s+/hosting-upload-files/\s*\{', original))
    if len(anchors) != 1:
        raise ValueError('Expected one archive location')
    pos = anchors[0].start()
    return original[:pos] + '    ' + INCLUDE + '\n' + original[pos:]


def write_atomic(path, data, owner=None):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        if owner:
            os.fchown(f.fileno(), owner.st_uid, owner.st_gid)
        os.fchmod(f.fileno(), owner.st_mode & 0o777 if owner else 0o644)
    os.replace(f.name, path)


def check(host, path, api=False):
    # Connect locally while validating the certificate against the public host.
    with socket.create_connection(('localhost', 443), timeout=5) as raw:
        with ssl.create_default_context().wrap_socket(raw, server_hostname=host) as conn:
            method = 'GET' if api else 'HEAD'
            conn.sendall(f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n'.encode('ascii'))
            response = http.client.HTTPResponse(conn)
            response.begin()
            if api:
                return response.status == 200 and json.loads(response.read(1024)).get('ok') is True
            return response.status == 200


def nginx(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def apply():
    if SITE.is_symlink() or SNIPPET.is_symlink():
        raise ValueError('Check nginx symlinks manually')
    nginx('nginx', '-t')
    original = SITE.read_bytes()
    owner = SITE.stat()
    updated = patched(original.decode()).encode()
    snippet = Path('infrastructure/surf-deployer.conf').read_bytes()
    previous = SNIPPET.read_bytes() if SNIPPET.exists() else None
    if previous is not None and not previous.startswith(b'# Managed by surf-deployer\n'):
        raise ValueError('Existing snippet belongs to another application')
    projects = json.loads(CONFIG.read_bytes())
    urls = [urlsplit(item['zip_url']) for item in projects]
    host = urls[0].hostname
    existing = [u.path for u in urls if check(host, u.path)]
    if updated != original or previous != snippet:
        directory = BACKUPS / datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S-%f')
        directory.mkdir(parents=True, mode=0o700)
        shutil.copy2(SITE, directory / 'default')
        if previous is not None:
            shutil.copy2(SNIPPET, directory / SNIPPET.name)
    try:
        if previous != snippet:
            write_atomic(SNIPPET, snippet)
        if original != updated:
            write_atomic(SITE, updated, owner)
        if updated != original or previous != snippet:
            nginx('nginx', '-t')
            nginx('systemctl', 'reload', 'nginx')
        for _ in range(20):
            try:
                if check(host, '/surf-deployer/health', True):
                    break
            except (ValueError, OSError, http.client.HTTPException):
                pass
            time.sleep(0.5)
        else:
            raise RuntimeError('HTTPS health check failed')
        if not all(check(host, path) for path in existing):
            raise RuntimeError('Archive URL verification failed')
        print('HTTPS OK, verified existing archives:', len(existing))
    except Exception:
        if updated != original:
            write_atomic(SITE, original, owner)
        if previous is not None and previous != snippet:
            write_atomic(SNIPPET, previous)
        elif previous is None:
            SNIPPET.unlink(missing_ok=True)
        nginx('nginx', '-t')
        nginx('systemctl', 'reload', 'nginx')
        raise


if __name__ == '__main__':
    try:
        apply()
    except Exception as exc:
        raise SystemExit('Nginx setup failed. Check the site, TLS and local logs. ' + type(exc).__name__)
