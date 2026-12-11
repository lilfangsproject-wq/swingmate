# Roster calendar

## Sub-features

Browse months and return to the current date.

## How to get to it (user POV)

Open **Roster**, use **Next month**, then select **Jump to today** by the date field.

## Driving it with Playwright

Confirm that **Jump to date** changes after navigating to the next month. Select **Jump to today** and verify the date field and pressed calendar day match the fixture date. The active navigation item stays on Roster.

## Gotchas

The browser test fixes the clock in the Perth timezone so it can verify the same date at either width.
