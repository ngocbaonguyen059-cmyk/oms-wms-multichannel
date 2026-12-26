"""Local launch and first administrator setup using the existing Python environment."""
import os
from pathlib import Path
import subprocess
import sys
import threading
import urllib.request
import webbrowser
import time


def main():
    directory = Path(__file__).resolve().parent
    os.chdir(directory)
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
    try:
        import django
        django.setup()
    except ImportError:
        print("Install backend requirements using the existing .venv first.")
        print('..\\..\\.venv\\Scripts\\python.exe -m pip install -r requirements.txt')
        return 1

    address = "http://127.0.0.1:8000"
    try:
        with urllib.request.urlopen(address + "/api/v1/auth/session", timeout=1) as response:
            if response.status == 200:
                webbrowser.open(address)
                return 0
    except OSError:
        pass
    for command in [("migrate", "--noinput"), ("seed_workspace",)]:
        subprocess.run([sys.executable, "manage.py", *command], check=True)

    from django.contrib.auth import get_user_model
    if not get_user_model().objects.filter(is_superuser=True, is_active=True).exists():
        print("\nCreate your first administrator. Choose your email and password below.")
        subprocess.run([sys.executable, "manage.py", "createsuperuser"], check=True)

    def open_when_ready():
        for _ in range(40):
            try:
                with urllib.request.urlopen(address + "/api/v1/auth/session", timeout=1):
                    webbrowser.open(address)
                    return
            except OSError:
                time.sleep(0.25)

    threading.Thread(target=open_when_ready, daemon=True).start()
    print("Keep this window open while using the local backend. Press Ctrl+C to stop.")
    return subprocess.call([sys.executable, "manage.py", "runserver", "127.0.0.1:8000", "--noreload"])


if __name__ == "__main__":
    raise SystemExit(main())
