import asyncio
import json
import subprocess
import sys
import urllib.request
from pathlib import Path

from playwright.async_api import async_playwright


ROOT = Path(__file__).resolve().parents[1]
PRIMARY = "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"
FALLBACK = "https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"
THREE_SOURCE = urllib.request.urlopen(
    PRIMARY,
    timeout=30,
).read()
THREE_INTEGRITY = "sha384-CI3ELBVUz9XQO+97x6nwMDPosPR5XvsxW2ua7N1Xeygeh1IxtgqtCkGfQY9WWdHu"


async def scenario(browser, template, primary_status, fallback_status):
    context = await browser.new_context(viewport={"width": 390, "height": 844})
    page = await context.new_page()
    if primary_status == "no-global":
        await page.add_init_script(
            """
            window.__qaPrimaryAssigned = false;
            window.__qaFallbackAssigned = false;
            let qaFallbackValue;
            Object.defineProperty(window, "THREE", {
                configurable: true,
                get() {
                    return window.__qaFallbackAssigned ? qaFallbackValue : undefined;
                },
                set(value) {
                    if (!window.__qaPrimaryAssigned) {
                        window.__qaPrimaryAssigned = true;
                        return;
                    }
                    qaFallbackValue = value;
                    window.__qaFallbackAssigned = true;
                }
            });
            """
        )
    counts = {PRIMARY: 0, FALLBACK: 0}
    failed = []
    console_errors = []
    page.on("request", lambda request: counts.__setitem__(
        request.url, counts.get(request.url, 0) + 1
    ) if request.url in counts else None)
    page.on("requestfailed", lambda request: failed.append(request.url))
    page.on("console", lambda message: console_errors.append(message.text)
              if message.type == "error" else None)

    async def route_handler(route):
        url = route.request.url
        if url.endswith("/favicon.ico"):
            await route.fulfill(status=204, body="")
            return
        if url.endswith(f"/templates/{template}/index.html") and fallback_status in (
            "existing-failed",
            "existing-pending",
            "existing-fail-after",
        ):
            with urllib.request.urlopen(url, timeout=30) as response:
                html = response.read().decode("utf-8")
            existing = (
                f'<script src="{PRIMARY}" integrity="{THREE_INTEGRITY}" '
                'crossorigin="anonymous" referrerpolicy="no-referrer"></script>'
            )
            html = html.replace("<head>", "<head>" + existing, 1)
            await route.fulfill(status=200, content_type="text/html", body=html)
            return
        if url == PRIMARY:
            if fallback_status == "existing-pending":
                await asyncio.sleep(0.6)
                await route.fulfill(status=200, content_type="application/javascript", body=THREE_SOURCE)
            elif fallback_status == "existing-fail-after":
                await asyncio.sleep(0.6)
                await route.abort("failed")
            elif primary_status == "fail":
                await route.abort("failed")
            elif primary_status == "no-global":
                await route.fulfill(status=200, content_type="application/javascript", body=THREE_SOURCE)
            else:
                await route.fulfill(status=200, content_type="application/javascript", body=THREE_SOURCE)
        elif url == FALLBACK:
            if fallback_status == "fail":
                await route.abort("failed")
            elif fallback_status == "no-global":
                await route.fulfill(status=200, content_type="application/javascript", body=THREE_SOURCE)
            else:
                await route.fulfill(status=200, content_type="application/javascript", body=THREE_SOURCE)
        else:
            await route.continue_()

    await context.route("**/*", route_handler)
    wait_until = (
        "domcontentloaded"
        if fallback_status in ("existing-pending", "existing-fail-after")
        else "load"
    )
    await page.goto(
        f"http://127.0.0.1:4173/templates/{template}/index.html",
        wait_until=wait_until,
        timeout=15000,
    )
    await page.wait_for_timeout(300)

    if fallback_status == "existing-failed":
        concurrent = await page.evaluate(
            """async () => {
                if (typeof window.loadCrushifyThree !== "function") {
                    return {available: false, samePromise: false, states: ["not-exported"]};
                }
                const calls = [window.loadCrushifyThree(), window.loadCrushifyThree(), window.loadCrushifyThree()];
                const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 2500));
                const settled = await Promise.race([
                    Promise.allSettled(calls).then((results) => ({
                        states: results.map((result) => result.status)
                    })),
                    timeout
                ]);
                return {
                    available: true,
                    samePromise: calls[0] === calls[1] && calls[1] === calls[2],
                    states: typeof settled === "string" ? [settled] : settled.states
                };
            }"""
        )
    else:
        concurrent = await page.evaluate(
            """async () => {
                const calls = [window.loadCrushifyThree(), window.loadCrushifyThree(), window.loadCrushifyThree()];
                const results = await Promise.allSettled(calls);
                return {
                    samePromise: calls[0] === calls[1] && calls[1] === calls[2],
                    states: results.map((result) => result.status)
                };
            }"""
        )
    await page.wait_for_timeout(300)

    state = await page.evaluate(
        """template => {
            return {
                template,
                three: !!window.THREE,
                universe: !!window.__universe,
                love: !!window.__love,
                scriptCount: [...document.scripts].filter((script) =>
                    script.src === "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js" ||
                    script.src === "https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"
                ).length,
                fallback: template === "our-universe"
                    ? document.querySelector("#cv2") !== null || document.querySelector("#note")?.hidden === false
                    : document.querySelector("#fb")?.hidden === false
            };
        }""",
        template,
    )

    await context.close()
    return {
        "counts": counts,
        "failed": failed,
        "consoleErrors": console_errors,
        "concurrent": concurrent,
        "state": state,
    }


async def dependency_failure_scenario(browser, template):
    context = await browser.new_context(
        viewport={"width": 390, "height": 844},
        reduced_motion="reduce",
    )
    page = await context.new_page()
    requests = []
    api_requests = []
    errors = []
    csp_errors = []
    bad_responses = []
    await page.add_init_script(
        """
        window.__qaRafCalls = 0;
        const qaRequestAnimationFrame = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (callback) => {
            window.__qaRafCalls += 1;
            return qaRequestAnimationFrame(callback);
        };
        """
    )
    page.on("request", lambda request: requests.append(request.url))
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on(
        "console",
        lambda message: csp_errors.append(message.text)
        if message.type == "error"
        and ("content security policy" in message.text.lower() or "integrity" in message.text.lower())
        else None,
    )
    page.on(
        "response",
        lambda response: bad_responses.append(
            {"url": response.url, "status": response.status}
        )
        if response.status >= 400
        else None,
    )

    async def route_handler(route):
        url = route.request.url
        if url.endswith("/shared/guest-draft.js"):
            await route.fulfill(
                body=(
                    "window.CrushifyGuestDraft={createStore(){return{"
                    "cleanupExpired:async()=>{},save:async()=>({draftId:'qa'})"
                    "}}};"
                )
            )
        elif url.startswith("http://127.0.0.1:4173/") and "/api/" in url:
            api_requests.append(url)
            await route.abort()
        elif url.startswith("http://127.0.0.1:4173/"):
            await route.continue_()
        else:
            await route.abort()

    await context.route("**/*", route_handler)
    await page.goto(
        f"http://127.0.0.1:4173/templates/{template}/index.html?guest=1",
        wait_until="domcontentloaded",
        timeout=15000,
    )
    if template == "our-universe":
        await page.locator("#cv2").wait_for(state="attached", timeout=15000)
    elif template == "love-letter":
        await page.locator("#app.fallback").wait_for(state="visible", timeout=15000)
    else:
        await page.locator("body.twod, body.nogl").wait_for(
            state="attached",
            timeout=15000,
        )
    if template == "our-memories":
        await page.locator('#tabs [data-v="pv"]').click()
        await page.locator("#openBtn").click()
        await page.locator("#fb").wait_for(state="visible", timeout=5000)
        await page.locator("#tl button").nth(1).click()
        await page.locator("#fb h2").filter(has_text="Hành trình đôi mình").wait_for(
            state="visible",
            timeout=5000,
        )
    elif template == "our-universe":
        await page.locator("#b-st").click()
        await page.locator("#story").wait_for(state="visible", timeout=5000)
        await page.locator("#s-x").click()
    elif template == "love-letter":
        await page.locator("#open").click()
        assert "Đóng thư" in await page.locator("#open").inner_text()
    elif template == "say-yes":
        await page.locator('#tabs [data-v="pv"]').click()
        await page.locator("#note").wait_for(state="visible", timeout=5000)
        await page.locator("#yesB").click()
        await page.locator("body[data-ph=yes]").wait_for(state="attached", timeout=5000)
    elif template == "distance-means-nothing":
        await page.locator("#fallback").wait_for(state="visible", timeout=5000)
    controls_to_hide = {
        "our-universe": ["#b-auto", "#b-zin", "#b-zout", "#b-fx", "#b-explore"],
        "love-letter": ["#hud"],
        "our-memories": ["#reset", "#rot", "#prt"],
        "say-yes": ["#hHeart", "#hBox", "#reset", "#rot", "#prt"],
        "distance-means-nothing": ['#tools [data-a="skip"]'],
    }[template]
    for selector in controls_to_hide:
        assert not await page.locator(selector).is_visible(), selector

    await page.wait_for_timeout(300)
    if template == "our-universe":
        before = await page.evaluate("window.__qaRafCalls")
        await page.wait_for_timeout(250)
        after = await page.evaluate("window.__qaRafCalls")
        assert after == before, {"before": before, "after": after}

    await page.keyboard.press("Tab")
    state = await page.evaluate(
        """template => ({
            template,
            reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
            focusVisible: document.activeElement.matches(":focus-visible"),
            contentVisible: !!document.body.innerText.trim(),
            fallback: template === "our-universe"
                ? !!document.querySelector("#cv2") && !document.querySelector("#note").hidden
                : template === "love-letter"
                    ? document.querySelector("#app").classList.contains("fallback")
                        && !document.querySelector("#fb").hidden
                    : template === "our-memories"
                        ? document.body.classList.contains("twod")
                            && !document.querySelector("#fb").hidden
                        : template === "say-yes"
                            ? document.body.classList.contains("twod")
                                && !document.querySelector("#note").hidden
                            : document.body.classList.contains("nogl")
                                && !document.querySelector("#fallback").hidden
        })""",
        template,
    )
    vendor_requests = [
        url
        for url in requests
        if url.endswith(f"/templates/{template}/vendor/three.min.js")
    ]
    assert state["reducedMotion"], state
    assert state["focusVisible"], state
    assert state["contentVisible"], state
    assert state["fallback"], state
    assert not vendor_requests, vendor_requests
    assert not api_requests, api_requests
    assert not errors, errors
    assert not csp_errors, csp_errors
    assert not bad_responses, bad_responses
    await context.close()
    return {
        "state": state,
        "vendorRequests": vendor_requests,
        "apiRequests": api_requests,
        "errors": errors,
        "cspErrors": csp_errors,
        "badResponses": bad_responses,
    }


async def run():
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=True)
        output = {}
        for template in ("our-universe", "love-letter"):
            output[template] = {}
            output[template]["primary-success"] = await scenario(browser, template, "success", "success")
            output[template]["fallback-success"] = await scenario(browser, template, "fail", "success")
            output[template]["both-fail"] = await scenario(browser, template, "fail", "fail")
            output[template]["script-no-global"] = await scenario(browser, template, "no-global", "no-global")
            output[template]["existing-failed"] = await scenario(browser, template, "fail", "existing-failed")
            output[template]["existing-pending"] = await scenario(browser, template, "fail", "existing-pending")
            output[template]["existing-fail-after"] = await scenario(browser, template, "fail", "existing-fail-after")

            primary = output[template]["primary-success"]
            fallback = output[template]["fallback-success"]
            both = output[template]["both-fail"]
            no_global = output[template]["script-no-global"]
            existing = output[template]["existing-failed"]
            existing_pending = output[template]["existing-pending"]
            existing_fail_after = output[template]["existing-fail-after"]

            assert primary["counts"][PRIMARY] == 1, primary
            assert primary["counts"][FALLBACK] == 0, primary
            assert primary["concurrent"]["samePromise"], primary
            assert primary["state"]["scriptCount"] == 1, primary
            assert primary["state"]["fallback"] is False, primary

            assert fallback["counts"][PRIMARY] == 1, fallback
            assert fallback["counts"][FALLBACK] == 1, fallback
            assert fallback["concurrent"]["samePromise"], fallback
            assert fallback["state"]["scriptCount"] == 2, fallback
            assert fallback["state"]["fallback"] is False, fallback

            assert both["counts"][PRIMARY] == 1, both
            assert both["counts"][FALLBACK] == 1, both
            assert both["concurrent"]["states"] == ["rejected"] * 3, both
            assert both["state"]["scriptCount"] == 2, both
            assert both["state"]["fallback"] is True, both

            assert no_global["counts"][PRIMARY] == 1, no_global
            assert no_global["counts"][FALLBACK] == 1, no_global
            assert no_global["state"]["three"] is True, no_global
            assert no_global["state"]["fallback"] is False, no_global

            assert existing["counts"][PRIMARY] == 1, existing
            assert existing["concurrent"]["samePromise"], existing
            assert "timeout" not in existing["concurrent"]["states"], existing
            assert existing["counts"][FALLBACK] == 1, existing

            assert existing_pending["counts"][PRIMARY] == 1, existing_pending
            assert existing_pending["counts"][FALLBACK] == 0, existing_pending
            assert existing_pending["concurrent"]["samePromise"], existing_pending
            assert existing_pending["state"]["three"] is True, existing_pending

            assert existing_fail_after["counts"][PRIMARY] == 1, existing_fail_after
            assert existing_fail_after["counts"][FALLBACK] == 1, existing_fail_after
            assert existing_fail_after["concurrent"]["samePromise"], existing_fail_after
            assert existing_fail_after["state"]["three"] is True, existing_fail_after

        output["forced-dependency-failure"] = {}
        for template in (
            "our-universe",
            "love-letter",
            "our-memories",
            "say-yes",
            "distance-means-nothing",
        ):
            output["forced-dependency-failure"][template] = (
                await dependency_failure_scenario(browser, template)
            )
        await browser.close()
        print(json.dumps(output, indent=2))


def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", "4173", "--bind", "127.0.0.1"],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        asyncio.run(run())
    finally:
        server.terminate()
        server.wait(timeout=10)


if __name__ == "__main__":
    main()
