#!/usr/bin/python3
"""Record test-owned holders before exec, optionally pausing one before bootstrap."""
import os
import sys
import time
from pathlib import Path

args = sys.argv[1:]
if len(args) == 6 and args[0] == '-B' and args[1].endswith('/attended-pty.py') and args[2] == 'holder':
    start = Path('/proc/self/stat').read_text().rsplit(') ', 1)[1].split()[19]
    record = Path(args[3]) / 'fixture-holder.pid'
    staged = record.with_suffix('.tmp')
    staged.write_text(f'{os.getpid()} {start}\n')
    staged.replace(record)
    if boot := os.environ.get('ATTENDED_FIXTURE_BOOTSTRAP'):
        args[-1] = boot
    if pending := os.environ.get('ATTENDED_FIXTURE_HOLDER_BARRIER'):
        barrier = Path(pending)
        Path(pending + '.ready').write_text('owned holder paused')
        deadline = time.monotonic() + 20
        while not barrier.exists():
            if time.monotonic() > deadline:
                raise RuntimeError('Fixture holder barrier elapsed')
            time.sleep(0.01)
python = os.environ.get('ATTENDED_FIXTURE_REAL_PYTHON', sys.executable)
os.execv(python, [python, *args])
