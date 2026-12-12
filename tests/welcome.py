"""Check the first visit without signing in or uploading personal data."""
import sys
from playwright.sync_api import sync_playwright, expect


def check(browser, url, width):
    page = browser.new_page(viewport={"width": width, "height": 844})
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    assert page.goto(url).ok
    intro = page.locator(".shift-intro")
    expect(intro).to_be_visible()
    intro.locator("#begin-intro").click()
    expect(intro.locator("#setup-residential")).to_be_visible()
    intro.locator("#begin-intro").click()
    expect(intro.locator("#setup-residential")).to_be_hidden()
    before = page.evaluate("JSON.stringify(localStorage)")
    for mode, expected in [
        ("local", ["Smoko", "Saturday", "$1,600", "Footy"]),
        ("fifo", ["home", "7 days", "Karratha", "$9,800", "Fishing"]),
    ]:
        intro.locator(f'[data-example-mode="{mode}"]').click()
        intro.locator("#explore-intro").click()
        for text in expected:
            expect(intro.locator(".intro-display")).to_contain_text(text)
            intro.locator("#tour-next").click()
        expect(intro.locator("#setup-residential")).to_be_visible()
        intro.locator("#begin-intro").click()
        buttons = intro.locator("[data-example]")
        expect(buttons).to_have_count(len(expected))
        for index, text in enumerate(expected):
            buttons.nth(index).click()
            expect(intro.locator(".intro-display")).to_contain_text(text)
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert before == page.evaluate("JSON.stringify(localStorage)")
    intro.get_by_role("link", name="Compare more FIFO rosters").click()
    expect(page.locator("#sample-swing")).to_be_visible()
    page.get_by_role("link", name="Exit sample").click()
    expect(intro).to_be_visible()
    intro.locator("#begin-intro").click()
    page.get_by_role("button", name="I work locally").click()
    page.get_by_role("button", name="Save work setup").click()
    expect(page.locator("#side-roster")).to_contain_text("5/2")
    page.reload()
    expect(page.locator("#p-title")).to_have_text("Today")
    expect(intro).to_have_count(0)
    expect(page.locator("#side-roster")).to_contain_text("5/2")
    assert not errors, errors
    page.close()
    print(width, "passed both examples, detailed sample, local setup and reload")


if __name__ == "__main__":
    with sync_playwright() as playwright:
        engine = getattr(playwright, sys.argv[2] if len(sys.argv)>2 else "chromium")
        browser = engine.launch(**({"executable_path": sys.argv[3]} if len(sys.argv)>3 else {}))
        for width in (320, 390, 1440):
            check(browser, sys.argv[1], width)
        browser.close()
