# iPhone app

The App Store version. It is separate from the website in the root of this repository.

- `app.config.json`: name, bundle ID, server addresses and public keys. Never put secret keys here.
- `src/index.html`: the screens. `src/native.js`: iPhone features, AI server and subscriptions.
- `npm test` drives the app in a browser. `npm run sync` updates the Xcode project (needs Node 24).
- `/codemagic.yaml` builds it for TestFlight. `legal/` holds draft policy pages.

The name can change at any time, up to and after launch. The bundle ID can't change once a build has been uploaded, so choose one that doesn't contain the app's name. Update it in both `app.config.json` and `codemagic.yaml`.

## Subscription setup in RevenueCat

- One entitlement with the identifier `pro`.
- One current offering with a monthly and an annual package. Prices and trials come from App Store Connect.
- A webhook to `<apiUrl>/revenuecat`, with its Authorization header set to `REVENUECAT_WEBHOOK_SECRET`.
