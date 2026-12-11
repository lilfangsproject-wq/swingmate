#!/usr/bin/env python3
"""Exercise SwingMate's responsive navigation in Chromium with a fresh roster."""

import argparse
import re
from datetime import datetime
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright

TEST_TIME = datetime(2026, 12, 11, 12, tzinfo=ZoneInfo("Australia/Perth"))
TEST_DATE = TEST_TIME.date().isoformat()

VIEWS = {
    "Today": ".today-countdown",
    "Roster": ".cal-grid",
    "Flights": "#open-flight-modal",
    "Pay": "#pay-check",
    "Time off": "#ck-form",
    "Customisations": "#customisation-settings",
}


def check_navigation(browser, url, width):
    mobile = width == 390
    nav_name = "Mobile navigation" if mobile else "Main navigation"
    page = browser.new_page(
        viewport={"width": width, "height": 844},
        timezone_id="Australia/Perth",
        is_mobile=mobile,
        has_touch=mobile,
    )
    page.clock.set_fixed_time(TEST_TIME)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    try:
        response = page.goto(url, wait_until="domcontentloaded")
        assert response.ok, f"Page returned HTTP {response.status}"
        print(f"{width}px {nav_name}, HTTP {response.status}")
        nav = page.get_by_role("navigation", name=nav_name)
        app = page.locator("#app")
        title = page.locator("#p-title")

        def activate(button):
            if mobile:
                button.tap()
            else:
                button.click()

        def nav_button(name):
            return nav.get_by_role("button", name=name, exact=True)

        def check_view(name, action):
            expect(title).to_have_text(name)
            expect(title).to_be_focused()
            expect(title).to_be_in_viewport()
            expect(nav.locator('button[aria-current="page"]')).to_have_text(name)
            expect(nav_button(name)).to_have_class(re.compile(r"\bactive\b"))
            expect(app.locator(VIEWS[name])).to_be_visible()
            if name == "Today":
                expect(app.locator(VIEWS[name])).to_be_in_viewport()
            assert page.evaluate("window.scrollY") == 0, f"{name} did not scroll to the top"
            print(f"  {action} -> {name} view, active tab, heading focused, scrollY=0")

        for name in ("I fly to work (FIFO)", "Set up my roster manually", "8/6 Roster"):
            activate(page.get_by_role("button", name=name))
        page.get_by_label("First work shift").fill(TEST_DATE)
        activate(page.get_by_role("button", name="Save roster"))
        expect(page.locator("#side-roster")).to_have_text("8/6 · 8 on / 6 off")
        check_view("Today", "Save roster")

        for name in ("Roster", "Flights", "Pay", "Time off", "Customisations", "Today"):
            activate(nav_button(name))
            check_view(name, f"Navigation {name}")

        page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
        assert page.evaluate("window.scrollY") > 0, "Today view did not scroll"
        activate(nav_button("Today"))
        check_view("Today", "Reselect Today from below the fold")

        activate(page.get_by_role("button", name="Check my roster"))
        check_view("Roster", "Check my roster")
        roster_today = app.get_by_role("button", name="Today", exact=True)
        activate(roster_today)
        check_view("Today", "Roster Today")
        activate(nav_button("Roster"))
        roster_today.press("Enter")
        check_view("Today", "Roster Today by keyboard")

        activate(nav_button("Roster"))
        activate(page.get_by_role("button", name="Next month"))
        expect(page.get_by_label("Jump to date")).not_to_have_value(TEST_DATE)
        jump = app.get_by_role("button", name="Jump to today", exact=True)
        activate(jump)
        expect(page.get_by_label("Jump to date")).to_have_value(TEST_DATE)
        expect(app.locator(f'button[data-day="{TEST_DATE}"]')).to_have_attribute("aria-pressed", "true")
        expect(jump).to_be_focused()
        expect(nav_button("Roster")).to_have_attribute("aria-current", "page")
        print(f"  Jump to today -> selected {TEST_DATE} in Roster")

        assert not errors, f"Unexpected JavaScript errors: {errors}"
    finally:
        page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", help="SwingMate URL, including any cache-busting query")
    args = parser.parse_args()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for width in (390, 1440):
            check_navigation(browser, args.url, width)
    print("PASS: both Today controls and every navigation tab at 390px and 1440px")
