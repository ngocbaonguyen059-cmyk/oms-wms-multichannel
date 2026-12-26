"""Zero-dependency line coverage runner for core OMS-WMS backend algorithms (NFR-17)."""
import dis
import os
from pathlib import Path
import sys
import trace

BACKEND_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_DIR))
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')

CORE_FILES = [
    'identity/services.py',
    'catalog/geometry.py',
    'inventory/services.py',
    'inventory/slotting.py',
    'inventory/opening_views.py',
    'orders/services.py',
    'orders/presentation.py',
    'orders/import_views.py',
    'orders/return_views.py',
    'operations/services.py',
    'operations/signoffs.py',
    'operations/metrics.py',
    'operations/backup_tools.py',
    'channels/services.py',
    'channels/adapters/base.py',
    'channels/adapters/tiktok.py',
    'channels/adapters/shopee.py',
    'channels/adapters/lazada.py',
    'channels/adapters/registry.py',
]


def executable_lines(path):
    """Collect all bytecode-executable line numbers in a Python source file."""
    source = path.read_text(encoding='utf-8')
    code = compile(source, str(path), 'exec')
    lines = set()

    def walk(co):
        for _, lineno in dis.findlinestarts(co):
            if lineno is not None and lineno > 0:
                lines.add(lineno)
        for const in co.co_consts:
            if hasattr(const, 'co_code'):
                walk(const)

    walk(code)
    return lines


def main():
    import django
    from django.conf import settings
    from django.test.utils import get_runner

    # Ensure test-only fast password hasher is active for coverage runs too.
    if not settings.DEPLOYED:
        settings.PASSWORD_HASHERS = ['django.contrib.auth.hashers.MD5PasswordHasher']

    def execute():
        django.setup()
        TestRunner = get_runner(settings)
        runner = TestRunner(verbosity=0, interactive=False)
        return runner.run_tests(['tests'])

    tracer = trace.Trace(count=True, trace=False)
    failures = tracer.runfunc(execute)
    results = tracer.results()

    hit_by_file = {}
    for (filename, lineno), count in results.counts.items():
        if count > 0:
            norm = os.path.normcase(os.path.abspath(filename))
            hit_by_file.setdefault(norm, set()).add(lineno)

    print('\n=== CORE BACKEND COVERAGE REPORT (NFR-17) ===')
    print(f"{'Module':<35} {'Hit':>5} {'Total':>6} {'Cov %':>7}  Missing lines")
    print('-' * 85)
    total_hit = 0
    total_lines = 0
    below = []
    for rel in CORE_FILES:
        abs_path = (BACKEND_DIR / rel).resolve()
        exec_lines = executable_lines(abs_path)
        hits = hit_by_file.get(os.path.normcase(str(abs_path)), set()) & exec_lines
        missing = sorted(exec_lines - hits)
        pct = (len(hits) / len(exec_lines) * 100.0) if exec_lines else 100.0
        total_hit += len(hits)
        total_lines += len(exec_lines)
        if pct < 90.0:
            below.append((rel, pct, missing))
        miss_preview = ','.join(map(str, missing[:12])) + ('...' if len(missing) > 12 else '')
        print(f'{rel:<35} {len(hits):>5} {len(exec_lines):>6} {pct:>6.1f}%  {miss_preview}')

    overall = (total_hit / total_lines * 100.0) if total_lines else 100.0
    print('-' * 85)
    print(f"{'OVERALL CORE ALGORITHMS':<35} {total_hit:>5} {total_lines:>6} {overall:>6.1f}%")
    if failures:
        print(f'\nTEST FAILURES: {failures}')
        return 1
    if below:
        print(f'\nModules below 90%: {len(below)}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
