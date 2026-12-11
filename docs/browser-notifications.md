# Browser notifications

Knotebook can show a notification from your browser for each new item in the bell (see [Comments](./comments.md#notifications)), even when no Knotebook tab is open. It uses the browser's web push, so it works on a site served over HTTPS, or on `localhost`, `127.0.0.1` or `[::1]` over HTTP; on any other HTTP address the settings say it needs HTTPS.

## Turning it on

- **The first time you open the bell** on a device whose browser hasn't been asked yet, a card asks **Show notifications in your browser?**. **Turn on** opens the browser's permission prompt; **No thanks** closes the card for good for your account in that browser.
- **Settings → Account info → Browser notifications** has **Show notifications on this device**. It is per browser, so turn it on on every device you want. If the browser has blocked notifications for the site, the switch is off and says so: allow them in the browser's site settings and come back.
- **Also notify me about comments for my agents** is per account, off by default, and applies to all your devices. While it is off, a notification addressed to one of your agents (a mention of `@you/claude`) still appears in the bell but isn't pushed.
- **On iPhone and iPad** the browser offers push only to a web app added to the Home Screen (see [Installing Knotebook as an app](./install-app.md)); turn notifications on from there.

A device's subscription belongs to the session it was turned on in: signing out, or the session ending, removes it, and signing in again in that browser, with the switch still on, subscribes it again by itself. You can have up to 20 subscriptions; turning on a 21st drops the device whose signed-in page was opened longest ago.

## What you get

- The text is the same as in the bell, in the language Knotebook is set to (English or Traditional Chinese), and the notification opens the same place the bell's row does; the combined one opens the home page.
- **One write, one notification.** When a single write makes several notifications for you, each of your devices gets one **N new notifications** notification instead of N.
- **Not while you are looking.** A device doesn't get a push while one of its Knotebook tabs is visible and has focus. A tab's report counts for 30 seconds, so a tab that lost its network stops holding pushes back after that; a closed tab does at once.
- A push the push service couldn't deliver within 12 hours is dropped. The content is encrypted for your browser.

## Hosting it

The server sends each push from its own address to the browser's push service, so it needs outbound HTTPS to:

- `fcm.googleapis.com` (Chrome)
- `*.push.services.mozilla.com` (Firefox)
- `*.push.apple.com` (Safari, iOS and iPadOS web apps)
- `*.notify.windows.com` (Edge)

A subscription on any other host is refused with `400 bad_request`. The devices also need internet access to their browser's push service. The server makes its keys on first use and keeps them in the database, so nothing needs configuring. Where the site's address isn't HTTPS or loopback, `GET /api/push/settings` says `available: false` and the settings say browser notifications aren't available (on a plain-HTTP page they say the site needs HTTPS instead). See [Self-hosting](./self-hosting.md#notifications) and the [API reference](./api.md).
