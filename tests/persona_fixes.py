#!/usr/bin/env python3
"""Verify the four Impeccable persona findings at 390px and 1440px."""

import argparse
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright

TZ = ZoneInfo("Australia/Perth")
AFTER_SMOKO = datetime(2026, 12, 11, 11, 46, tzinfo=TZ)
BEFORE_SMOKO = datetime(2026, 12, 11, 8, 30, tzinfo=TZ)
OFF_DAY = datetime(2026, 12, 12, 12, 0, tzinfo=TZ)


def setup_residential(page, width):
    mobile = width == 390
    activate = (lambda loc: loc.tap()) if mobile else (lambda loc: loc.click())
    activate(page.get_by_role("button", name="I work locally"))
    activate(page.get_by_role("button", name="Save work setup"))
    expect(page.locator("#side-roster")).to_have_text("5/2 · 5 on / 2 off")
    return activate


def check_smoko_states(browser, url, width, shot_dir):
    mobile = width == 390
    cases = [
        (
            "after-smoko",
            AFTER_SMOKO,
            "Day shift ends in 3 hours 14 minutes",
            "No more smokos left on this shift.",
        ),
        (
            "before-smoko",
            BEFORE_SMOKO,
            "Day shift ends in 6 hours 30 minutes",
            "1 hour 30 minutes until smoko",
        ),
        (
            "off-day",
            OFF_DAY,
            "Day shift starts in 43 hours",
            "Next shift smoko · Mon, 14 Dec, 10:00 am AWST",
        ),
    ]
    for label, moment, expected_clock, expected_break in cases:
        page = browser.new_page(
            viewport={"width": width, "height": 844},
            timezone_id="Australia/Perth",
            is_mobile=mobile,
            has_touch=mobile,
        )
        page.clock.set_fixed_time(moment)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        try:
            response = page.goto(url, wait_until="domcontentloaded")
            assert response.ok, f"HTTP {response.status}"
            setup_residential(page, width)
            clock = page.locator("[data-shift-tools] [data-clock]")
            brk = page.locator("[data-shift-tools] [data-break]")
            expect(clock).to_have_text(expected_clock)
            expect(brk).to_contain_text(expected_break)
            assert "70 hours" not in brk.text_content(), f"Unexpected jump: {brk.text_content()}"
            if shot_dir and label == "after-smoko":
                page.emulate_media(reduced_motion="reduce")
                page.screenshot(path=str(shot_dir / f"today-smoko-{width}.png"))
            assert not errors, f"Page errors: {errors}"
            print(f"  [{width}px {label}] clock={clock.text_content()!r} | break={brk.text_content()!r}")
        finally:
            page.close()


def check_shift_modal_and_settings(browser, url, width, shot_dir):
    mobile = width == 390
    nav_name = "Mobile navigation" if mobile else "Main navigation"
    page = browser.new_page(
        viewport={"width": width, "height": 844},
        timezone_id="Australia/Perth",
        is_mobile=mobile,
        has_touch=mobile,
    )
    page.clock.set_fixed_time(AFTER_SMOKO)
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    try:
        response = page.goto(url, wait_until="domcontentloaded")
        assert response.ok, f"HTTP {response.status}"
        activate = setup_residential(page, width)
        nav = page.get_by_role("navigation", name=nav_name)

        # Finding 3: Change shift modal shows all 3 choices and gives visible feedback
        activate(nav.get_by_role("button", name="Roster", exact=True))
        expect(page.locator("#edit-selected-shift")).to_be_visible()
        activate(page.locator("#edit-selected-shift"))
        expect(page.locator("#shift-edit-form")).to_be_visible()

        day_opt = page.locator("#shift-edit-form .shift-choice", has_text="Day shift")
        night_opt = page.locator("#shift-edit-form .shift-choice", has_text="Night shift")
        off_opt = page.locator("#shift-edit-form .shift-choice", has_text="Day off / leave")
        for opt in (day_opt, night_opt, off_opt):
            expect(opt).to_be_visible()
        expect(day_opt).to_have_class("chip shift-choice active")

        # Clicking already-selected Day shift gives visible status feedback
        activate(day_opt)
        status = page.locator("#shift-edit-status")
        expect(status).to_be_visible()
        expect(status).to_contain_text("Day shift is already selected for this date")
        if shot_dir:
            page.screenshot(path=str(shot_dir / f"change-shift-day-{width}.png"))

        # Keyboard navigation across shift choices
        page.locator('#shift-edit-form input[name="type"][value="day"]').focus()
        page.keyboard.press("ArrowRight")
        expect(night_opt).to_have_class("chip shift-choice active")
        expect(page.locator("#shift-edit-start")).to_have_value("19:00")
        page.keyboard.press("ArrowLeft")
        expect(day_opt).to_have_class("chip shift-choice active")
        expect(page.locator("#shift-edit-start")).to_have_value("07:00")

        # Switching to Night shift updates active pill, times, and status
        activate(night_opt)
        expect(night_opt).to_have_class("chip shift-choice active")
        expect(day_opt).not_to_have_class("chip shift-choice active")
        expect(page.locator("#shift-edit-start")).to_have_value("19:00")
        expect(page.locator("#shift-edit-end")).to_have_value("03:00")
        expect(status).to_contain_text("Night shift")

        # Switching to Day off hides hours and saves cleanly
        activate(off_opt)
        expect(off_opt).to_have_class("chip shift-choice active")
        expect(page.locator("#shift-edit-hours")).to_be_hidden()
        expect(status).to_contain_text("Day off / leave selected")
        activate(page.locator('#shift-edit-form button[type="submit"]'))
        expect(page.locator(".calendar-selection")).to_contain_text("Day off · One-off change")
        print(f"  [{width}px change-shift] visible choices, re-click feedback, night switch, off save OK")

        # Findings 2 & 4: Settings -> Link code stays inside its box and Copy is anchored above
        activate(nav.get_by_role("button", name="Customisations", exact=True))
        settings = page.locator("#general-settings")
        activate(settings.locator("> summary"))
        code = page.locator("#link-code-value")
        copy_btn = page.locator("#copy-link-code")
        box = page.locator(".link-code-box")
        expect(code).to_be_visible()
        expect(copy_btn).to_be_visible()

        metrics = page.evaluate("""() => {
            const doc = document.documentElement;
            const settings = document.getElementById("general-settings");
            const box = document.querySelector(".link-code-box");
            const code = document.getElementById("link-code-value");
            const copy = document.getElementById("copy-link-code");
            const br = box.getBoundingClientRect();
            const cr = code.getBoundingClientRect();
            const cpr = copy.getBoundingClientRect();
            const sr = settings.getBoundingClientRect();
            return {
                docOverflow: doc.scrollWidth - doc.clientWidth,
                settingsOverflow: settings.scrollWidth - settings.clientWidth,
                boxOverflow: box.scrollWidth - box.clientWidth,
                codeOverflow: code.scrollWidth - code.clientWidth,
                codeInsideBox: cr.left >= br.left - 1 && cr.right <= br.right + 1,
                boxInsideSettings: br.left >= sr.left - 1 && br.right <= sr.right + 1,
                copyAboveCode: cpr.bottom <= cr.top + 1,
                codeTextLen: code.textContent.length,
            };
        }""")
        assert metrics["docOverflow"] <= 1, f"Viewport overflow: {metrics}"
        assert metrics["settingsOverflow"] <= 1, f"Settings overflow: {metrics}"
        assert metrics["boxOverflow"] <= 1, f"Link box overflow: {metrics}"
        assert metrics["codeOverflow"] <= 1, f"Link code overflow: {metrics}"
        assert metrics["codeInsideBox"], f"Code outside box: {metrics}"
        assert metrics["boxInsideSettings"], f"Box outside settings: {metrics}"
        assert metrics["copyAboveCode"], f"Copy button not above code: {metrics}"
        if shot_dir:
            page.emulate_media(reduced_motion="reduce")
            page.evaluate('document.getElementById("toast")?.classList.remove("show")')
            box.scroll_into_view_if_needed()
            page.screenshot(path=str(shot_dir / f"settings-link-code-{width}.png"))
        print(f"  [{width}px settings-link-code] {metrics}")
        assert not errors, f"Page errors: {errors}"
    finally:
        page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", help="SwingMate URL")
    parser.add_argument("--screenshots", type=Path, default=None, help="Directory to save verification screenshots")
    args = parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for width in (390, 1440):
            check_smoko_states(browser, args.url, width, args.screenshots)
            check_shift_modal_and_settings(browser, args.url, width, args.screenshots)
    print("PASS: all four persona findings verified at 390px and 1440px")
