import asyncio
import json
import subprocess
import threading
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = Path(
    r"C:\Users\ltdc9\.copilot\session-state\9207b786-e9d1-4404-ac39-b76e9d2f29f5"
    r"\files\a433-love-letter-browser"
)
PRIMARY = "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"
FALLBACK = "https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def generate_pngs():
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    colors = ("#ff0000", "#00aa55", "#2266ff", "#aa44cc")
    paths = []
    for index, color in enumerate(colors, start=1):
        path = EVIDENCE / f"photo-{index}.png"
        script = (
            "import('sharp').then(async ({default: sharp}) => "
            f"await sharp({{create: {{width: 96, height: 96, channels: 4, "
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
        paths.append(path)
    return paths


async def add_photos(page, paths):
    for path in paths:
        await page.locator("#up").set_input_files(str(path))
        await page.wait_for_timeout(300)
    await page.wait_for_function(
        "count => document.querySelectorAll('#thumbs .photo-thumb').length === count",
        arg=len(paths),
        timeout=10000,
    )


async def active_control(page):
    return await page.evaluate(
        "() => ({tag: document.activeElement?.tagName || '', "
        "id: document.activeElement?.id || '', "
        "name: document.activeElement?.getAttribute('aria-label') || '', "
        "visible: !!(document.activeElement?.getBoundingClientRect().width "
        "&& document.activeElement?.getBoundingClientRect().height), "
        "disabled: document.activeElement?.disabled === true})"
    )


async def thumb_state(page):
    return await page.locator("#thumbs .photo-thumb").evaluate_all(
        "(buttons) => buttons.map((button, index) => ({"
        "index, name: button.getAttribute('aria-label'), "
        "src: button.querySelector('img')?.getAttribute('src') || ''}))"
    )


async def deletion_scenario(
    browser,
    width,
    forced_failure,
    three_source,
    png_paths,
    scenario,
):
    context = await browser.new_context(
        viewport={"width": width, "height": 900},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    api_requests = []
    page_errors = []
    page.on("pageerror", lambda error: page_errors.append(str(error)))

    async def route_handler(route):
        url = route.request.url
        if url.startswith("http://127.0.0.1:4181/") and "/api/" in url:
            api_requests.append(url)
            await route.abort("failed")
        elif url.endswith("/shared/guest-draft.js"):
            await route.fulfill(body=(
                "window.CrushifyGuestDraft={createStore(){return{"
                "cleanupExpired:async()=>{},"
                "save:async()=>({draftId:'123e4567-e89b-42d3-a456-426614174000'}),"
                "load:async()=>{},delete:async()=>{}}}};"
            ))
        elif url in (PRIMARY, FALLBACK):
            if forced_failure:
                await route.abort("failed")
            elif url in (PRIMARY,):
                await route.fulfill(
                    status=200,
                    content_type="application/javascript",
                    body=three_source,
                )
            else:
                await route.fulfill(
                    status=200,
                    content_type="application/javascript",
                    body=three_source,
                )
        elif url.startswith("http://127.0.0.1:4181/"):
            await route.continue_()
        else:
            await route.abort("failed")

    await context.route("**/*", route_handler)
    response = await page.goto(
        "http://127.0.0.1:4181/templates/love-letter/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(700)

    if scenario == "only":
        await add_photos(page, png_paths[:1])
        index = 0
    else:
        await add_photos(page, png_paths)
        index = {"first": 0, "middle": 1, "last": 3}[scenario]

    before = await thumb_state(page)
    deleted_src = before[index]["src"]
    button = page.locator("#thumbs .photo-thumb").nth(index)
    await button.focus()
    await page.keyboard.press("Enter")
    await page.wait_for_timeout(300)

    after = await thumb_state(page)
    active = await active_control(page)
    assert len(after) == len(before) - 1
    assert deleted_src not in [item["src"] for item in after]

    if scenario == "first":
        expected_name = "Xóa ảnh kỷ niệm 1"
        expected_id = ""
    elif scenario == "middle":
        expected_name = "Xóa ảnh kỷ niệm 2"
        expected_id = ""
    elif scenario == "last":
        expected_name = "Xóa ảnh kỷ niệm 3"
        expected_id = ""
    else:
        expected_name = ""
        expected_id = "pick-photos"

    assert active["visible"]
    assert not active["disabled"]
    assert active["id"] == expected_id, active
    assert active["name"] == expected_name, active

    await page.keyboard.press("Tab")
    tab_active = await active_control(page)
    await page.keyboard.press("Shift+Tab")
    shift_active = await active_control(page)

    assert response.status == 200
    assert not page_errors, page_errors
    assert not api_requests
    await context.close()
    return {
        "width": width,
        "mode": "fallback" if forced_failure else "normal",
        "scenario": scenario,
        "beforeCount": len(before),
        "afterCount": len(after),
        "deletedSrcAbsent": deleted_src not in [item["src"] for item in after],
        "before": before,
        "after": after,
        "active": active,
        "tabActive": tab_active,
        "shiftActive": shift_active,
    }


async def preview_scenario(browser, width, forced_failure, three_source):
    context = await browser.new_context(
        viewport={"width": width, "height": 900},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    api_requests = []
    page_errors = []
    page.on("pageerror", lambda error: page_errors.append(str(error)))

    async def route_handler(route):
        url = route.request.url
        if url.startswith("http://127.0.0.1:4181/") and "/api/" in url:
            api_requests.append(url)
            await route.abort("failed")
        elif url.endswith("/shared/guest-draft.js"):
            await route.fulfill(body=(
                "window.CrushifyGuestDraft={createStore(){return{"
                "cleanupExpired:async()=>{},"
                "save:async()=>({draftId:'123e4567-e89b-42d3-a456-426614174000'}),"
                "load:async()=>{},delete:async()=>{}}}};"
            ))
        elif url in (PRIMARY, FALLBACK):
            if forced_failure:
                await route.abort("failed")
            else:
                await route.fulfill(
                    status=200,
                    content_type="application/javascript",
                    body=three_source,
                )
        elif url.startswith("http://127.0.0.1:4181/"):
            await route.continue_()
        else:
            await route.abort("failed")

    await context.route("**/*", route_handler)
    response = await page.goto(
        "http://127.0.0.1:4181/templates/love-letter/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(700)

    preview = page.locator("#b-pv")
    await preview.focus()
    await page.keyboard.press("Enter")
    await page.wait_for_timeout(150)
    open_state = await page.locator("#app").evaluate(
        "(app) => ({rc: app.classList.contains('rc'), "
        "active: document.activeElement?.id || ''})"
    )
    assert open_state["rc"] is True
    assert open_state["active"] == "exit"

    await page.keyboard.press("Escape")
    await page.wait_for_timeout(150)
    escape_state = await page.locator("#app").evaluate(
        "(app) => ({rc: app.classList.contains('rc'), "
        "active: document.activeElement?.id || ''})"
    )
    assert escape_state["rc"] is False
    assert escape_state["active"] == "b-pv"

    await preview.focus()
    await page.keyboard.press("Enter")
    await page.wait_for_timeout(150)
    reopen_state = await page.locator("#app").evaluate(
        "(app) => ({rc: app.classList.contains('rc'), "
        "active: document.activeElement?.id || ''})"
    )
    assert reopen_state["rc"] is True
    assert reopen_state["active"] == "exit"

    await page.locator("#exit").press("Enter")
    await page.wait_for_timeout(150)
    explicit_state = await page.locator("#app").evaluate(
        "(app) => ({rc: app.classList.contains('rc'), "
        "active: document.activeElement?.id || ''})"
    )
    assert explicit_state["rc"] is False
    assert explicit_state["active"] == "b-pv"

    for _ in range(2):
        await preview.focus()
        await page.keyboard.press("Enter")
        await page.wait_for_timeout(100)
        assert await page.locator("#app").evaluate(
            "(app) => app.classList.contains('rc')"
        )
        await page.keyboard.press("Escape")
        await page.wait_for_timeout(100)
        assert not await page.locator("#app").evaluate(
            "(app) => app.classList.contains('rc')"
        )
        assert (await active_control(page))["id"] == "b-pv"

    assert response.status == 200
    assert not page_errors
    assert not api_requests
    await context.close()
    return {
        "width": width,
        "mode": "fallback" if forced_failure else "normal",
        "open": open_state,
        "escape": escape_state,
        "reopen": reopen_state,
        "explicitClose": explicit_state,
        "repeatedCycles": 2,
    }


async def run():
    try:
        three_source = urllib.request.urlopen(PRIMARY, timeout=30).read()
    except Exception as error:
        raise RuntimeError(f"Three.js dependency blocked: {error}") from error

    png_paths = generate_pngs()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)
        deletion_results = []
        preview_results = []
        for width in (375, 1440):
            for forced_failure in (False, True):
                for scenario in ("first", "middle", "last", "only"):
                    deletion_results.append(await deletion_scenario(
                        browser,
                        width,
                        forced_failure,
                        three_source,
                        png_paths,
                        scenario,
                    ))
                preview_results.append(await preview_scenario(
                    browser,
                    width,
                    forced_failure,
                    three_source,
                ))
        await browser.close()

    output = {
        "deletion": deletion_results,
        "preview": preview_results,
        "evidence": str(EVIDENCE),
    }
    (EVIDENCE / "a433-browser-results.json").write_text(
        json.dumps(output, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(json.dumps(output, ensure_ascii=True, indent=2))


def main():
    server = ThreadingHTTPServer(
        ("127.0.0.1", 4181),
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
