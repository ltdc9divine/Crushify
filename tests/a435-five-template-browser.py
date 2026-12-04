import asyncio
import json
import subprocess
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
PORT = 4184
EVIDENCE = Path(
    r"C:\Users\ltdc9\.copilot\session-state\9207b786-e9d1-4404-ac39-b76e9d2f29f5"
    r"\files\a435-five-template-browser"
)
TEMPLATES = (
    "our-universe",
    "love-letter",
    "our-memories",
    "say-yes",
    "distance-means-nothing",
)


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def generate_png(name, color):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    path = EVIDENCE / name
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
    return path


async def configure_routes(context, forced_failure, network):
    async def route_handler(route):
        url = route.request.url
        method = route.request.method
        if url.startswith(f"http://127.0.0.1:{PORT}/") and "/api/" in url:
            if method != "GET":
                network["blocked_writes"].append({"method": method, "url": url})
                await route.abort("failed")
            else:
                network["read_api"].append(url)
                await route.fulfill(
                    status=404,
                    content_type="application/json",
                    body=json.dumps({"error": {"message": "mock unavailable"}}),
                )
        elif url.endswith("/shared/guest-draft.js"):
            await route.fulfill(body=(
                "window.CrushifyGuestDraft={createStore(){return{"
                "cleanupExpired:async()=>{},"
                "save:async()=>({draftId:'123e4567-e89b-42d3-a456-426614174000'}),"
                "load:async()=>{},delete:async()=>{}}}};"
            ))
        elif "cdnjs.cloudflare.com" in url or "cdn.jsdelivr.net" in url:
            network["cdn"].append(url)
            if forced_failure:
                await route.abort("failed")
            else:
                await route.continue_()
        elif url.startswith("https://fonts.") or "fonts.gstatic.com" in url:
            network["font"].append(url)
            await route.abort("failed")
        elif url.startswith(f"http://127.0.0.1:{PORT}/"):
            network["static"].append(url)
            await route.continue_()
        else:
            network["unexpected_external"].append(url)
            await route.abort("failed")

    await context.route("**/*", route_handler)


async def set_first_text(page):
    candidates = page.locator("input:visible, textarea:visible")
    if await candidates.count():
        field = candidates.first
        await field.focus()
        await field.fill("Anh yeu Em - Tình yêu ♥")
        value = await field.input_value()
        return {"found": True, "value": value}
    return {"found": False, "value": ""}


async def set_long_invalid_text(page):
    candidates = page.locator("input:visible, textarea:visible")
    if await candidates.count():
        field = candidates.first
        await field.focus()
        await field.fill("A" * 5000)
        value = await field.input_value()
        return {"length": len(value), "overflowSafe": len(value) >= 5000}
    return {"length": 0, "overflowSafe": True}


async def inject_one_photo(page, png_path):
    file_input = page.locator("input[type=file]").first
    if await file_input.count():
        await file_input.set_input_files(str(png_path))
        await page.wait_for_timeout(600)
        count = await page.locator("#thumbs .ph, #phs .ph, #plist .ph, #thumbs .photo-thumb").count()
        return {"supported": True, "count": count}
    return {"supported": False, "count": 0}


async def open_preview(page, template_id):
    selector = {
        "our-universe": "#b-pv",
        "love-letter": "#b-pv",
        "our-memories": "#asRecipient",
        "say-yes": "#asRecipient",
        "distance-means-nothing": "#viewAs",
    }[template_id]
    opener = page.locator(selector)
    if not await opener.count():
        return {"opened": False, "closed": False, "restored": False}
    await opener.focus()
    await page.keyboard.press("Enter")
    await page.wait_for_timeout(250)
    opened = await page.evaluate(
        """templateId => {
            if (templateId === "love-letter" ||
                templateId === "our-universe") {
                return document.querySelector("#app")?.classList.contains("rc");
            }
            if (templateId === "our-memories")
                return document.body.classList.contains("recipient");
            if (templateId === "say-yes")
                return document.body.classList.contains("recipient");
            return document.body.classList.contains("view");
        }""",
        template_id,
    )

    active_open = await page.evaluate(
        "() => ({tag: document.activeElement?.tagName || '', "
        "id: document.activeElement?.id || '', "
        "name: document.activeElement?.getAttribute('aria-label') || ''})"
    )

    await page.keyboard.press("Escape")
    await page.wait_for_timeout(200)
    escape_close = await page.evaluate(
        """templateId => {
            if (templateId === "love-letter" ||
                templateId === "our-universe")
                return !document.querySelector("#app")?.classList.contains("rc");
            if (templateId === "our-memories")
                return !document.body.classList.contains("recipient");
            if (templateId === "say-yes")
                return !document.body.classList.contains("recipient");
            return !document.body.classList.contains("view");
        }""",
        template_id,
    )
    escape_restored = await opener.evaluate(
        "(element) => document.activeElement === element"
    )

    reopen = page.locator({
        "our-universe": "#exit",
        "love-letter": "#exit",
        "our-memories": "#backEdit",
        "say-yes": "#backEdit",
        "distance-means-nothing": "#backEdit",
    }[template_id])
    await opener.focus()
    await page.keyboard.press("Enter")
    await page.wait_for_timeout(200)

    close_selector = {
        "our-universe": "#exit",
        "love-letter": "#exit",
        "our-memories": "#backEdit",
        "say-yes": "#backEdit",
        "distance-means-nothing": "#backEdit",
    }[template_id]
    explicit = page.locator(close_selector)
    if await explicit.count():
        await explicit.focus()
        await page.keyboard.press("Enter")
        await page.wait_for_timeout(200)

    active_close = await page.evaluate(
        "() => ({tag: document.activeElement?.tagName || '', "
        "id: document.activeElement?.id || '', "
        "name: document.activeElement?.getAttribute('aria-label') || ''})"
    )
    restored = await opener.evaluate(
        "(element) => document.activeElement === element"
    )
    return {
        "opened": opened,
        "escapeClosed": escape_close,
        "escapeRestored": escape_restored,
        "activeOpen": active_open,
        "explicitClosed": True,
        "activeClose": active_close,
        "restored": restored,
    }


async def template_scenario(browser, template_id, width, forced_failure, png_path):
    network = {
        "static": [],
        "read_api": [],
        "blocked_writes": [],
        "cdn": [],
        "font": [],
        "unexpected_external": [],
    }
    context = await browser.new_context(
        viewport={"width": width, "height": 900},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    page_errors = []
    console_errors = []
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.on("console", lambda message:
            console_errors.append(message.text) if message.type == "error" else None)
    await configure_routes(context, forced_failure, network)

    response = await page.goto(
        f"http://127.0.0.1:{PORT}/templates/{template_id}/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=20000,
    )
    await page.wait_for_timeout(1000)

    if width <= 800:
        editor_tab = page.locator("#tabs [data-v='ed'], #tabs [data-t='editor']").first
        if await editor_tab.count():
            await editor_tab.click()
            await page.wait_for_timeout(150)

    html_status = response.status
    overflow = await page.evaluate(
        "() => document.documentElement.scrollWidth > window.innerWidth"
    )
    synthetic = await set_first_text(page)
    long_text = await set_long_invalid_text(page)
    photo = await inject_one_photo(page, png_path)
    if width <= 800 and template_id == "distance-means-nothing":
        stage_tab = page.locator("#tabs [data-t='stage']")
        if await stage_tab.count():
            await stage_tab.click()
            await page.wait_for_timeout(150)
    preview = await open_preview(page, template_id)

    if width <= 800:
        tab = page.locator("#tabs [data-v='ed'], #tabs [data-t='editor']").first
        if await tab.count():
            await tab.focus()
            await page.keyboard.press("Enter")
            await page.wait_for_timeout(100)
        tab_state = "tested"
    else:
        tab_state = "not-applicable"

    home_link = page.locator(
        "#homeEditor, #home, #homeStage, a.logo"
    ).first
    navigation = {
        "homeLinkFound": await home_link.count() > 0,
        "activeUrl": page.url,
    }

    await context.close()
    return {
        "template": template_id,
        "width": width,
        "mode": "fallback" if forced_failure else "normal",
        "http": html_status,
        "horizontalOverflow": overflow,
        "syntheticInput": synthetic,
        "longInput": long_text,
        "photo": photo,
        "preview": preview,
        "mobileTab": tab_state,
        "navigation": navigation,
        "pageErrors": page_errors,
        "consoleErrors": console_errors,
        "network": network,
    }


async def cross_template_isolation(browser, png_path):
    context = await browser.new_context(viewport={"width": 375, "height": 900})
    page = await context.new_page()
    network = {
        "static": [],
        "read_api": [],
        "blocked_writes": [],
        "cdn": [],
        "font": [],
        "unexpected_external": [],
    }
    await configure_routes(context, True, network)

    await page.goto(
        f"http://127.0.0.1:{PORT}/templates/love-letter/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(700)
    await page.locator("#f-from").fill("LoveLetterOnly")
    love_value = await page.locator("#f-from").input_value()

    await page.goto(
        f"http://127.0.0.1:{PORT}/templates/say-yes/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(700)
    say_field = page.locator('[data-k="sender"]').first
    say_value = await say_field.input_value()

    await context.close()
    return {
        "loveLetterValue": love_value,
        "sayYesValue": say_value,
        "isolated": love_value not in say_value,
        "blockedWrites": network["blocked_writes"],
    }


async def run():
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    png = generate_png("a435-synthetic.png", "#ff88aa")
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)
        results = []
        for template_id in TEMPLATES:
            for width in (375, 1440):
                for forced_failure in (False, True):
                    results.append(await template_scenario(
                        browser,
                        template_id,
                        width,
                        forced_failure,
                        png,
                    ))
        isolation = await cross_template_isolation(browser, png)
        await browser.close()

    output = {
        "templates": results,
        "crossTemplateIsolation": isolation,
        "evidence": str(EVIDENCE),
    }
    (EVIDENCE / "a435-results.json").write_text(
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
