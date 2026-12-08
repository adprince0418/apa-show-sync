# APA show sync

Copies your upcoming Whatnot shows into the "APA Show" entries in Shopify, which feed the
homepage show posters, the header's "Next show" button and the "We are live" bar.

Runs on Render as a cron job every 20 minutes: `node sync.mjs`.

## Settings (Render > apa-show-sync > Environment)

| Key | What it is |
| --- | --- |
| `WHATNOT_API_KEY` | Your Whatnot Seller API key |
| `SHOPIFY_CLIENT_ID` | Client ID of the "APA show sync" app in the Shopify Dev Dashboard |
| `SHOPIFY_CLIENT_SECRET` | Client secret of that app |
| `SHOPIFY_STORE` | `rh7utr-kt.myshopify.com` |
| `DRY_RUN` | `1` = only log what would change. `0` = make the changes |

## What it changes

- Keeps the nearest 5 upcoming Whatnot shows (`MAX_SHOWS`), one APA Show entry each (handle `wn-<show id>`).
- Fills the poster from the Whatnot thumbnail. A poster you set yourself is never replaced.
- Removes a synced entry once its show ends or is cancelled on Whatnot, or drops out of the nearest 5.
- Never touches entries you made by hand (any handle not starting with `wn-`) or past shows.
