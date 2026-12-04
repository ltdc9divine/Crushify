import asyncio
import json
import os
import subprocess
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
PORT = 4183
DESIGN_ID = "11111111-1111-4111-8111-111111111111"
EVIDENCE = Path(os.environ.get(
    "CRUSHIFY_EVIDENCE_DIR",
    tempfile.mkdtemp(prefix="crushify-a434-"),
))


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


CATALOG = {
    "currency": "VND",
    "pricing_policy": {
        "version": "standard-v1",
        "catalog_enabled": True,
        "template_base_price_minor": 59000,
        "included_hosting_months": 1,
        "additional_month_price_minor": 10000,
        "lifetime_price_minor": 199000,
        "currency": "VND",
    },
    "products": [
        {"id": "our-universe", "title": "Our Universe", "schema_version": 1,
         "base_price_minor": 59000, "currency": "VND", "available": True},
        {"id": "love-letter", "title": "Love Letter", "schema_version": 2,
         "base_price_minor": 59000, "currency": "VND", "available": True},
        {"id": "our-memories", "title": "Our Memories", "schema_version": 1,
         "base_price_minor": 59000, "currency": "VND", "available": True},
        {"id": "say-yes", "title": "Say Yes", "schema_version": 1,
         "base_price_minor": 59000, "currency": "VND", "available": True},
        {"id": "distance-means-nothing", "title": "Distance Means Nothing",
         "schema_version": 1, "base_price_minor": 59000, "currency": "VND",
         "available": True},
    ],
    "storage_durations": [
        {"id": "1-month", "title": "1 thang", "duration_months": 1,
         "lifetime": False, "amount_minor": 59000, "currency": "VND",
         "enabled": True, "price_configured": True},
        {"id": "3-months", "title": "3 thang", "duration_months": 3,
         "lifetime": False, "amount_minor": 79000, "currency": "VND",
         "enabled": True, "price_configured": True},
        {"id": "12-months", "title": "12 thang", "duration_months": 12,
         "lifetime": False, "amount_minor": 169000, "currency": "VND",
         "enabled": True, "price_configured": True},
        {"id": "lifetime", "title": "Tron doi", "duration_months": None,
         "lifetime": True, "amount_minor": 199000, "currency": "VND",
         "enabled": True, "price_configured": True},
    ],
    "checkout_enabled": False,
}


DESIGN = {
    "design_id": DESIGN_ID,
    "revision": 1,
    "template_id": "love-letter",
    "schema_version": 2,
    "data": {
        "from": "An",
        "to": "Em",
        "title": "Kiem thu",
        "msg": "Noi dung tieng Viet ♥",
        "secret": "",
        "theme": "rose",
        "spd": "1",
        "photos": [],
    },
}


async def route_context(context, network):
    async def route_handler(route):
        request = route.request
        url = request.url
        method = request.method

        if url.startswith(f"http://127.0.0.1:{PORT}/") and method != "GET":
            network["blocked_writes"].append({"method": method, "url": url})
            await route.abort("failed")
        elif url.startswith(f"http://127.0.0.1:{PORT}/") and "/api/" in url:
            network["read_api"].append(url)
            if url.endswith("/api/v1/catalog"):
                await route.fulfill(status=200, content_type="application/json",
                                    body=json.dumps(CATALOG))
            elif url.endswith("/api/v1/customers/me"):
                await route.fulfill(status=200, content_type="application/json",
                                    body=json.dumps({"email": "a434@example.test",
                                                      "csrf_token": "a434-csrf"}))
            elif url.endswith(f"/api/v1/designs/{DESIGN_ID}"):
                await route.fulfill(status=200, content_type="application/json",
                                    body=json.dumps(DESIGN))
            elif "/api/v1/orders" in url:
                await route.fulfill(status=200, content_type="application/json",
                                    body=json.dumps({"orders": [], "next_cursor": None}))
            else:
                await route.fulfill(status=404, content_type="application/json",
                                    body=json.dumps({"error": {"message": "mock not found"}}))
        elif url.endswith("/shared/guest-draft.js"):
            await route.fulfill(body=(
                "window.CrushifyGuestDraft={createStore(){return{"
                "cleanupExpired:async()=>{},"
                "save:async()=>({draftId:'123e4567-e89b-42d3-a456-426614174000'}),"
                "load:async()=>{},delete:async()=>{}}}};"
            ))
        elif url.startswith(f"http://127.0.0.1:{PORT}/"):
            network["static"].append(url)
            await route.continue_()
        elif url.startswith("https://fonts.") or "cdnjs.cloudflare.com" in url or "cdn.jsdelivr.net" in url:
            network["external"].append(url)
            await route.abort("failed")
        else:
            network["unexpected_external"].append(url)
            await route.abort("failed")

    await context.route("**/*", route_handler)


async def homepage_scenario(browser, width):
    network = {"static": [], "read_api": [], "blocked_writes": [],
               "external": [], "unexpected_external": []}
    context = await browser.new_context(
        viewport={"width": width, "height": 900},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    errors = []
    warnings = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message:
            warnings.append(message.text) if message.type in ("warning", "error") else None)
    await route_context(context, network)

    response = await page.goto(
        f"http://127.0.0.1:{PORT}/index.html",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(700)

    cards = await page.locator(".template-card").count()
    overflow = await page.evaluate(
        "() => document.documentElement.scrollWidth > window.innerWidth"
    )

    menu = {}
    if width <= 700:
        toggle = page.locator("#menuToggle")
        await toggle.focus()
        await page.keyboard.press("Enter")
        await page.wait_for_timeout(50)
        menu["opened"] = await page.locator("#mainNav").evaluate(
            "(nav) => nav.classList.contains('open')"
        )
        menu["ariaExpanded"] = await toggle.get_attribute("aria-expanded")
        await page.keyboard.press("Escape")
        menu["closedByEscape"] = not await page.locator("#mainNav").evaluate(
            "(nav) => nav.classList.contains('open')"
        )
        menu["focusRestored"] = await toggle.evaluate(
            "(button) => document.activeElement === button"
        )
    else:
        menu["opened"] = "not-applicable"
        menu["ariaExpanded"] = "not-applicable"
        menu["closedByEscape"] = "not-applicable"
        menu["focusRestored"] = "not-applicable"

    # Open and close a native homepage preview dialog.
    preview_open = False
    preview_close = False
    first_preview = page.locator(".template-preview").first
    if await first_preview.count():
        await first_preview.click()
        preview_open = await page.locator("#previewModal").evaluate(
            "(dialog) => dialog.open"
        )
        await page.keyboard.press("Escape")
        preview_close = not await page.locator("#previewModal").evaluate(
            "(dialog) => dialog.open"
        )

    card_navigation = {}
    first_card_link = page.locator(".template-card-link").first
    if await first_card_link.count():
        expected_text = await first_card_link.text_content()
        await first_card_link.click()
        await page.wait_for_timeout(500)
        card_navigation = {
            "expected": expected_text,
            "url": page.url,
            "http": (await page.evaluate("() => performance.getEntriesByType('navigation')[0]?.responseEnd ? document.readyState : document.readyState")),
        }
        await page.go_back(wait_until="domcontentloaded")
        await page.wait_for_timeout(300)
        card_navigation["returned"] = "templates/our-universe" not in page.url

    catalog_text = await page.locator("#pricingAvailability").text_content()
    await context.close()
    return {
        "width": width,
        "http": response.status,
        "cards": cards,
        "horizontalOverflow": overflow,
        "menu": menu,
        "previewDialog": {"open": preview_open, "closedByEscape": preview_close},
        "cardNavigation": card_navigation,
        "catalogStatus": catalog_text,
        "network": network,
        "pageErrors": errors,
        "consoleWarnings": warnings,
    }


async def template_scenario(browser, width, template_id):
    network = {"static": [], "read_api": [], "blocked_writes": [],
               "external": [], "unexpected_external": []}
    context = await browser.new_context(
        viewport={"width": width, "height": 900},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    await route_context(context, network)

    response = await page.goto(
        f"http://127.0.0.1:{PORT}/templates/{template_id}/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(900)

    editor_tab = page.locator("#tabs [data-t='editor']")
    if width <= 800 and await editor_tab.count():
        await editor_tab.first.click()
        await page.wait_for_timeout(100)

    visible_inputs = await page.locator(
        "input:visible, textarea:visible, select:visible"
    ).count()

    text_input = page.locator("input:visible, textarea:visible").first
    personalized = False
    if await text_input.count():
        await text_input.focus()
        await text_input.fill("Anh Yeu Em - Tình yêu & emoji ♥")
        personalized = await text_input.input_value()

    horizontal_overflow = await page.evaluate(
        "() => document.documentElement.scrollWidth > window.innerWidth"
    )
    body_text = await page.locator("body").inner_text()

    await context.close()
    return {
        "width": width,
        "template": template_id,
        "http": response.status,
        "visibleInputs": visible_inputs,
        "sampleValue": personalized,
        "hasVietnameseText": any(
            token in body_text
            for token in ("Gửi", "Chào", "Người", "Mình", "Việt", "Kỷ")
        ),
        "horizontalOverflow": horizontal_overflow,
        "network": network,
        "pageErrors": errors,
    }


async def checkout_scenario(browser, width):
    network = {"static": [], "read_api": [], "blocked_writes": [],
               "external": [], "unexpected_external": []}
    context = await browser.new_context(
        viewport={"width": width, "height": 900},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    await route_context(context, network)

    response = await page.goto(
        f"http://127.0.0.1:{PORT}/checkout/?design_id={DESIGN_ID}",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    await page.wait_for_timeout(1200)

    checkout_visible = await page.locator("#checkout-panel").is_visible()
    design_name = await page.locator("#design-template").text_content()
    monthly_total = await page.locator("#order-total-preview").text_content()

    await page.locator("#hosting-months").fill("3")
    await page.wait_for_timeout(100)
    three_month_total = await page.locator("#order-total-preview").text_content()

    await page.locator("#duration-type").select_option("lifetime")
    await page.wait_for_timeout(100)
    lifetime_total = await page.locator("#order-total-preview").text_content()

    await page.locator("#terms-confirm").check()
    submit_enabled = await page.locator("#submit-order").is_enabled()

    await page.locator("#duration-type").select_option("monthly")
    await page.locator("#hosting-months").fill("0")
    await page.wait_for_timeout(100)
    invalid_month_note = await page.locator("#duration-note").text_content()
    invalid_submit_enabled = await page.locator("#submit-order").is_enabled()

    overflow = await page.evaluate(
        "() => document.documentElement.scrollWidth > window.innerWidth"
    )

    await context.close()
    return {
        "width": width,
        "http": response.status,
        "checkoutVisible": checkout_visible,
        "design": design_name,
        "monthly1Total": monthly_total,
        "monthly3Total": three_month_total,
        "lifetimeTotal": lifetime_total,
        "submitEnabledAfterTerms": submit_enabled,
        "invalidMonthNote": invalid_month_note,
        "submitEnabledAfterInvalidMonth": invalid_submit_enabled,
        "horizontalOverflow": overflow,
        "network": network,
        "pageErrors": errors,
    }


async def run():
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)

        homepage = [
            await homepage_scenario(browser, width)
            for width in (320, 375, 768, 1024, 1440)
        ]

        templates = []
        for width in (375, 1440):
            for template_id in (
                "our-universe",
                "love-letter",
                "our-memories",
                "say-yes",
                "distance-means-nothing",
            ):
                templates.append(await template_scenario(browser, width, template_id))

        checkout = [
            await checkout_scenario(browser, width)
            for width in (375, 1440)
        ]

        await browser.close()

    output = {
        "homepage": homepage,
        "templates": templates,
        "checkout": checkout,
        "evidence": str(EVIDENCE),
    }
    (EVIDENCE / "a434-browser-results.json").write_text(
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
