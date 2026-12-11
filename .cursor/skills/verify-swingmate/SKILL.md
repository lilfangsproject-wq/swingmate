---
name: verify-swingmate
description: Verify SwingMate's roster setup, dashboard navigation and calendar in Playwright at phone and desktop widths.
---

## Launch

From the repository root, run `python3 -m http.server --bind 127.0.0.1 8769` in a dedicated terminal. Verify against `http://127.0.0.1:8769/`. The GitHub Pages site needs no build or sign-in for these workflows.

## Doctor

Run `curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8769/` and check for `200`. The server terminal should log the request. The browser test checks that the FIFO setup button works from an empty profile.

## Drive

Install Playwright and Chromium if absent with `python3 -m pip install playwright` and `python3 -m playwright install chromium`. From the repository root, run `python3 -u tests/tab_navigation.py http://127.0.0.1:8769/`. For deployment verification, pass the GitHub Pages URL with a fresh query string. The test uses separate browser contexts with fixture data and drives the controls at 390 px and 1440 px.

See the [feature map](features/README.md) for the user paths and expected results.

## Evidence

Keep the command, exit status and output in the job report. Each action records the resulting view or selected date. The test checks view content, active tab, focus and scroll destination, and fails on uncaught page errors.

## Cleanup

Close the dedicated server with Ctrl+C once the test exits. Playwright closes its browser contexts. Keep the report outside the browser session.
