"""Serve the existing UI through the same origin as authenticated APIs."""
import mimetypes
from pathlib import Path

from django.http import FileResponse, Http404, HttpResponse
from django.urls import path
from django.views.decorators.cache import never_cache


FRONTEND_ROOT = Path(__file__).resolve().parents[2]


@never_cache
def dashboard(request):
    return html_response(FRONTEND_ROOT / "index.html")


@never_cache
def editor(request):
    return html_response(FRONTEND_ROOT / "warehouse-editor" / "index.html")


@never_cache
def staff(request):
    return html_response(FRONTEND_ROOT / "staff" / "index.html")


def html_response(file):
    markup = file.read_text(encoding="utf-8")
    markup = markup.replace('name="oms-auth-mode" content="demo"',
                            'name="oms-auth-mode" content="server"')
    return HttpResponse(markup)


def asset(request, folder="", filename="favicon.svg"):
    directory = (FRONTEND_ROOT / folder).resolve()
    file = (directory / filename).resolve()
    if not file.is_relative_to(directory) or file.suffix not in {".js", ".css", ".svg", ".woff2"}:
        raise Http404
    if any(part.startswith(".") for part in Path(filename).parts) or not file.is_file():
        raise Http404
    response = FileResponse(file.open("rb"), content_type=mimetypes.guess_type(file.name)[0] or "application/octet-stream")
    response["Cache-Control"] = "no-cache"
    return response


urlpatterns = [
    path("", dashboard),
    path("index.html", dashboard),
    path("warehouse-editor/", editor),
    path("warehouse-editor/index.html", editor),
    path("staff/", staff),
    path("staff", staff),
    path("staff/index.html", staff),
    path("src/<path:filename>", asset, {"folder": "src"}),
    path("warehouse-editor/<path:filename>", asset, {"folder": "warehouse-editor"}),
    path("staff/<path:filename>", asset, {"folder": "staff"}),
    path("favicon.svg", asset),
]
