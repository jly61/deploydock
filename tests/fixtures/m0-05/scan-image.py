"""Scan a tiny fixture image, including gzip blobs and nested tar layers, without extraction."""
import base64
import gzip
import io
import json
import re
import subprocess
import sys
import tarfile

LIMIT = 10 * 1024 * 1024

def scan(data, needles, counters, depth=0):
    assert len(data) <= LIMIT and depth <= 5, 'SCAN_BUDGET'
    assert not any(needle in data for needle in needles), 'SECRET_LEAK'
    if data.startswith(b'\x1f\x8b'):
        counters['gzipBlobs'] += 1
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            scan(stream.read(LIMIT + 1), needles, counters, depth + 1)
        return
    try:
        archive = tarfile.open(fileobj=io.BytesIO(data), mode='r:')
    except tarfile.ReadError:
        return
    counters['tarArchives'] += 1
    with archive:
        for member in archive:
            if member.isfile():
                assert member.size <= LIMIT, 'SCAN_BUDGET'
                stream = archive.extractfile(member)
                assert stream is not None
                counters['files'] += 1
                scan(stream.read(LIMIT + 1), needles, counters, depth + 1)

def counters():
    return {'tarArchives': 0, 'gzipBlobs': 0, 'files': 0}

def self_test():
    secret = b'synthetic-layer-canary'
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as archive:
        payload = gzip.compress(secret)
        info = tarfile.TarInfo('blobs/sha256/fixture')
        info.size = len(payload)
        archive.addfile(info, io.BytesIO(payload))
    try:
        scan(buffer.getvalue(), [secret], counters())
    except AssertionError as error:
        assert str(error) == 'SECRET_LEAK'
    else:
        raise AssertionError('POSITIVE_CONTROL_FAILED')
    scan(buffer.getvalue(), [b'absent-canary'], counters())
    print('SCANNER_SELF_TEST_PASS')

if __name__ == '__main__':
    if sys.argv[1:] == ['--self-test']:
        self_test()
    else:
        assert len(sys.argv) == 2 and re.fullmatch(r'sha256:[0-9a-f]{64}', sys.argv[1])
        needles = [base64.b64decode(value, validate=True) for value in json.load(sys.stdin)]
        assert needles and all(needles)
        process = subprocess.Popen(['/usr/bin/sudo', '-n', 'docker', 'image', 'save', sys.argv[1]], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        assert process.stdout is not None
        try:
            data = process.stdout.read(LIMIT + 1)
            assert len(data) <= LIMIT, 'SCAN_BUDGET'
            assert process.wait(timeout=30) == 0, 'IMAGE_SAVE_FAILED'
            result = counters()
            scan(data, needles, result)
            assert result['tarArchives'] >= 2, 'IMAGE_LAYER_NOT_INSPECTED'
            print(json.dumps({'status': 'PASS', **result, 'archiveBytes': len(data)}))
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
