# Navigation

## Sub-features

Bottom navigation, desktop sidebar and the Today shortcut in Roster.

## How to get to it (user POV)

Save a roster. Use the bottom navigation on a phone or the sidebar on desktop. Open Roster to find the second **Today** button.

## Driving it with Playwright

Scope each navigation click to the accessible navigation region. In Roster, scope **Today** to the app content. Check the destination heading and view content, the active navigation button, heading focus and scroll position.

## Gotchas

At either width, Roster has two visible **Today** buttons. **Jump to today** selects a date in the calendar.
