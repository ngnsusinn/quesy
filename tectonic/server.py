import json
import subprocess
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore


STYLE = Path(__file__).with_name("ex_test.sty")
MAX_BODY_BYTES = 2 * 1024 * 1024
MAX_TIMEOUT_SECONDS = 240
COMPILE_SLOTS = BoundedSemaphore(2)


class RequestHandler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def respond(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def json_response(self, status, payload):
        self.respond(status, json.dumps(payload).encode("utf-8"), "application/json")

    def do_GET(self):
        if self.path == "/health":
            self.json_response(HTTPStatus.OK, {"status": "ok"})
        else:
            self.json_response(HTTPStatus.NOT_FOUND, {"detail": "Route not found"})

    def do_POST(self):
        if self.path != "/compile":
            self.json_response(HTTPStatus.NOT_FOUND, {"detail": "Route not found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            self.json_response(HTTPStatus.BAD_REQUEST, {"detail": "Expected a JSON request body"})
            return
        if length > MAX_BODY_BYTES:
            self.json_response(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"detail": "Request exceeds 2 MiB"})
            return

        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            source = payload["latex_code"]
            timeout = payload.get("timeout_s", 60)
            if not isinstance(source, str) or not source.strip():
                raise ValueError
            source_bytes = source.encode("utf-8")
            if type(timeout) is not int or not 1 <= timeout <= MAX_TIMEOUT_SECONDS:
                raise ValueError
        except (KeyError, TypeError, ValueError, RecursionError):
            self.json_response(HTTPStatus.BAD_REQUEST, {
                "detail": "Provide non-empty latex_code and an integer timeout_s between 1 and 240"
            })
            return

        if not COMPILE_SLOTS.acquire(blocking=False):
            self.json_response(HTTPStatus.SERVICE_UNAVAILABLE, {"detail": "Tectonic is busy. Retry shortly."})
            return
        try:
            pdf = compile_document(source_bytes, timeout)
        except subprocess.TimeoutExpired:
            self.json_response(HTTPStatus.GATEWAY_TIMEOUT, {"detail": f"Compilation timed out after {timeout}s"})
        except ValueError as error:
            self.json_response(HTTPStatus.UNPROCESSABLE_ENTITY, {"detail": str(error)})
        except OSError as error:
            self.log_error("Compilation I/O error: %s", error)
            self.json_response(HTTPStatus.INTERNAL_SERVER_ERROR, {"detail": "Compilation I/O error; see service logs"})
        else:
            self.respond(HTTPStatus.OK, pdf, "application/pdf")
        finally:
            COMPILE_SLOTS.release()


def compile_document(source, timeout):
    with TemporaryDirectory(prefix="tectonic-") as directory:
        workdir = Path(directory)
        (workdir / "document.tex").write_bytes(source)
        copyfile(STYLE, workdir / STYLE.name)
        with (workdir / "compiler.log").open("w+b") as log:
            result = subprocess.run(
                ["tectonic", "--untrusted", "--color", "never", "--outdir", ".", "document.tex"],
                cwd=workdir, stdout=log, stderr=subprocess.STDOUT, timeout=timeout, check=False,
            )
            pdf_path = workdir / "document.pdf"
            if result.returncode != 0 or not pdf_path.is_file():
                log.seek(max(0, log.tell() - 4000))
                message = log.read().decode("utf-8", errors="replace").strip()
                raise ValueError(message or "Tectonic did not generate a PDF")
        return pdf_path.read_bytes()


if __name__ == "__main__":
    with ThreadingHTTPServer(("0.0.0.0", 8090), RequestHandler) as server:
        server.serve_forever()
