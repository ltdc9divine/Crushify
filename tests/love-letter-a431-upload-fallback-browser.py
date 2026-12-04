import asyncio
import json
import subprocess
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = Path(
    r"C:\Users\ltdc9\.copilot\session-state\9207b786-e9d1-4404-ac39-b76e9d2f29f5"
    r"\files\a431-love-letter-upload-fallback"
)
PORT = 4182


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def generate_file(name, color, width=64, height=64):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    path = EVIDENCE / name
    script = (
        "import('sharp').then(async ({default: sharp}) => "
        f"await sharp({{create: {{width: {width}, height: {height}, channels: 4, "
        f"background: '{color}'}}}}).jpeg().toFile({json.dumps(str(path))})"
        ").catch(error => { console.error(error.message); process.exit(1) })"
    )
    subprocess.run(
        ["node", "-e", script],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return path


def pad_exact_4mb(name, color):
    path = generate_file(name, color, width=512, height=512)
    data = path.read_bytes()
    if len(data) >= 4 * 1024 * 1024:
        data = data[: 4 * 1024 * 1024]
    else:
        data += b"\x00" * (4 * 1024 * 1024 - len(data))
    path.write_bytes(data)
    return path


def generate_over_limit_png(name):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    path = EVIDENCE / name
    script = (
        "(async()=>{const sharp=(await import('sharp')).default;"
        "const {randomFillSync}=await import('crypto');"
        "const width=1600,height=1600,raw=Buffer.alloc(width*height*4);"
        "randomFillSync(raw);"
        "await sharp(raw,{raw:{width,height,channels:4}}).png().toFile("
        f"{json.dumps(str(path))});"
        "})().catch(error=>{console.error(error.message);process.exit(1)})"
    )
    subprocess.run(["node", "-e", script], cwd=ROOT, check=True,
                   capture_output=True, text=True)
    return path


def generate_png(name, color):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    path = EVIDENCE / name
    script = (
        "import('sharp').then(async ({default: sharp}) => "
        f"await sharp({{create: {{width: 64, height: 64, channels: 4, "
        f"background: '{color}'}}}}).png().toFile({json.dumps(str(path))})"
        ").catch(error => { console.error(error.message); process.exit(1) })"
    )
    subprocess.run(
        ["node", "-e", script],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return path


async def route_context(context, api_requests):
    async def route_handler(route):
        url = route.request.url
        if url.startswith(f"http://127.0.0.1:{PORT}/") and "/api/" in url:
            api_requests.append(url)
            await route.abort("failed")
        elif url.endswith("/shared/guest-draft.js"):
            await route.fulfill(body=(
                "window.CrushifyGuestDraft={createStore(){return{"
                "cleanupExpired:async()=>{},"
                "save:async()=>({draftId:'123e4567-e89b-42d3-a456-426614174000'}),"
                "load:async()=>{},delete:async()=>{}}}};"
            ))
        elif url.startswith("http://127.0.0.1:%d/" % PORT):
            await route.continue_()
        else:
            await route.abort("failed")

    await context.route("**/*", route_handler)


async def thumb_count(page):
    return await page.locator("#thumbs .photo-thumb").count()


async def upload_scenarios(browser, png, jpeg, over_limit, unsupported):
    results = []
    for width in (375, 1440):
        context = await browser.new_context(viewport={"width": width, "height": 900})
        page = await context.new_page()
        api_requests = []
        page_errors = []
        page.on("pageerror", lambda error: page_errors.append(str(error)))
        await route_context(context, api_requests)
        response = await page.goto(
            f"http://127.0.0.1:{PORT}/templates/love-letter/index.html?guest=1",
            wait_until="domcontentloaded",
            timeout=15000,
        )
        await page.wait_for_timeout(800)
        await page.evaluate(
            "() => {"
            "window.__qaUploadFileSizes=[];"
            "document.addEventListener('change', event => {"
            "const input=event.target;"
            "if(input?.id==='up') window.__qaUploadFileSizes="
            "[...window.__qaUploadFileSizes,...[...((input.files)||[])].map(file=>file.size)];"
            "}, true);}"
        )
        await page.locator("#up").set_input_files(str(png))
        await page.wait_for_function(
            "() => document.querySelectorAll('#thumbs .photo-thumb').length === 1",
            timeout=10000,
        )
        valid_png_count = await thumb_count(page)
        valid_png_toast = await page.locator("#toast").text_content()

        await page.locator("#up").set_input_files(str(jpeg))
        await page.wait_for_function(
            "() => document.querySelectorAll('#thumbs .photo-thumb').length === 2",
            timeout=10000,
        )
        valid_jpeg_count = await thumb_count(page)

        before_rejected = await thumb_count(page)
        await page.locator("#up").set_input_files(str(unsupported))
        await page.wait_for_timeout(250)
        unsupported_count = await thumb_count(page)
        unsupported_toast = await page.locator("#toast").text_content()

        await page.locator("#up").set_input_files(str(over_limit))
        await page.wait_for_timeout(250)
        oversized_count = await thumb_count(page)
        oversized_toast = await page.locator("#toast").text_content()

        exact_path = pad_exact_4mb("exact-4mb.jpg", "#abcdef")
        exact_size = exact_path.stat().st_size
        await page.locator("#up").set_input_files(str(exact_path))
        exact_browser_bytes = await page.evaluate(
            "() => window.__qaUploadFileSizes["
            "window.__qaUploadFileSizes.length - 1] || 0"
        )
        await page.wait_for_timeout(250)
        exact_count = await thumb_count(page)
        exact_toast = await page.locator("#toast").text_content()

        before_limit = await thumb_count(page)
        for extra in range(2):
            await page.locator("#up").set_input_files(
                str(generate_png(f"limit-extra-{width}-{extra}.png", "#654321"))
            )
            await page.wait_for_timeout(250)
        limit_count = await thumb_count(page)
        limit_toast = await page.locator("#toast").text_content()

        results.append({
            "width": width,
            "http": response.status,
            "validPngCount": valid_png_count,
            "validPngToast": valid_png_toast,
            "validJpegCount": valid_jpeg_count,
            "unsupportedCount": unsupported_count,
            "unsupportedToast": unsupported_toast,
            "oversizedCount": oversized_count,
            "oversizedToast": oversized_toast,
            "beforeLimit": before_limit,
            "limitCount": limit_count,
            "limitToast": limit_toast,
            "exactBoundaryBytes": exact_size,
            "exactBrowserBytes": exact_browser_bytes,
            "exactCount": exact_count,
            "exactToast": exact_toast,
            "apiRequests": api_requests,
            "pageErrors": page_errors,
        })
        await context.close()
    return results


async def fallback_scenario(browser):
    results = []
    import base64
    valid_url = f"http://127.0.0.1:{PORT}/valid-fallback.png"
    missing_url = f"http://127.0.0.1:{PORT}/missing-fallback.png"
    legacy_payload = json.dumps({
        "from": "Anh",
        "to": "Em",
        "title": "Fallback",
        "msg": "Kiểm thử ảnh",
        "secret": "",
        "theme": "rose",
        "spd": "1",
        "photos": [
            {"url": valid_url, "caption": "Ảnh hợp lệ"},
            {"url": missing_url, "caption": "Ảnh lỗi"},
        ],
    })
    legacy_param = base64.b64encode(legacy_payload.encode("utf-8")).decode("ascii")
    for width in (375, 1440):
        context = await browser.new_context(viewport={"width": width, "height": 900})
        page = await context.new_page()
        api_requests = []
        page_errors = []
        page.on("pageerror", lambda error: page_errors.append(str(error)))

        async def route_handler(route):
            url = route.request.url
            if url.startswith("data:"):
                await route.continue_()
            elif url.startswith(f"http://127.0.0.1:{PORT}/") and "/api/" in url:
                api_requests.append(url)
                await route.abort("failed")
            elif url == valid_url:
                await route.fulfill(
                    status=200,
                    content_type="image/png",
                    body=generate_png("fallback-valid.png", "#88ccff").read_bytes(),
                )
            elif url == missing_url:
                await route.abort("failed")
            elif url.endswith("/shared/guest-draft.js"):
                await route.fulfill(body=(
                    "window.CrushifyGuestDraft={createStore(){return{"
                    "cleanupExpired:async()=>{},"
                    "save:async()=>({draftId:'123e4567-e89b-42d3-a456-426614174000'}),"
                    "load:async()=>{},delete:async()=>{}}}};"
                ))
            elif url.startswith(f"http://127.0.0.1:{PORT}/"):
                await route.continue_()
            else:
                await route.abort("failed")

        await context.route("**/*", route_handler)
        response = await page.goto(
            f"http://127.0.0.1:{PORT}/templates/love-letter/index.html"
            f"?d={legacy_param}",
            wait_until="domcontentloaded",
            timeout=15000,
        )
        await page.wait_for_timeout(1500)
        thumb_count = await page.locator("#thumbs .photo-thumb").count()
        toast = await page.locator("#toast").text_content()
        broken_canvas = await page.evaluate(
            "() => {"
            "const canvases=[...document.querySelectorAll('#thumbs canvas')];"
            "return canvases.length;"
            "}"
        )
        fallback_editor = await page.evaluate(
            "() => ({pickVisible: document.querySelector('#pick-photos')"
            "?.getBoundingClientRect().height > 0,"
            "previewVisible: document.querySelector('#b-pv')"
            "?.getBoundingClientRect().height > 0,"
            "brokenImages: document.querySelectorAll('#thumbs img[src^=\"http\"]').length,"
            "thumbNames:[...document.querySelectorAll('#thumbs .photo-thumb')]"
            ".map(b=>b.getAttribute('aria-label'))})"
        )
        placeholder = thumb_count == 2 and "không tải được" in (toast or "")

        results.append({
            "width": width,
            "http": response.status,
            "thumbCount": thumb_count,
            "toast": toast,
            "brokenCanvasCount": broken_canvas,
            "fallbackCanvasRendered": placeholder,
            "editorUsable": fallback_editor,
            "apiRequests": api_requests,
            "pageErrors": page_errors,
        })
        await context.close()
    return results


async def run():
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    png = generate_png("valid.png", "#ff8888")
    jpeg = generate_file("valid.jpg", "#88ccff")
    over_limit = generate_over_limit_png("over-4mb.png")
    unsupported = EVIDENCE / "unsupported.txt"
    unsupported.write_text("not an image", encoding="ascii")

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)
        upload = await upload_scenarios(
            browser,
            png,
            jpeg,
            over_limit,
            unsupported,
        )
        fallback = await fallback_scenario(browser)
        await browser.close()

    output = {
        "upload": upload,
        "fallback": fallback,
        "evidence": str(EVIDENCE),
    }
    (EVIDENCE / "a431-results.json").write_text(
        json.dumps(output, ensure_ascii=True, indent=2),
        encoding="utf-8",
    )
    print(json.dumps(output, ensure_ascii=True, indent=2))


def main():
    server = ThreadingHTTPServer(
        ("127.0.0.1", PORT),
        partial(SimpleHTTPRequestHandler, directory=ROOT),
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        asyncio.run(run())
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)


if __name__ == "__main__":
    main()
