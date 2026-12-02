"""Stream generated downloads through the Vercel response size limit."""
from pathlib import Path

from fastapi.responses import FileResponse, StreamingResponse
from starlette.background import BackgroundTask

from backend.config import SERVERLESS


def generated_download(path: Path, filename: str, media_type: str, background: BackgroundTask | None = None):
    response = FileResponse(path, filename=filename, media_type=media_type, background=background)
    if not SERVERLESS:
        return response

    def chunks():
        with path.open("rb") as stream:
            yield from iter(lambda: stream.read(64 * 1024), b"")

    return StreamingResponse(chunks(), media_type=media_type, background=background, headers={
        "Content-Disposition": response.headers["content-disposition"],
    })
