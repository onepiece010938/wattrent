# Welcome to your Expo app 👋

This is an [Expo](https://expo.dev) project created with [`create-expo-app`](https://www.npmjs.com/package/create-expo-app).

## WattRent 1.2.1: reviewed OCR failover

- Keeps the configured primary model and switches between the approved Gemini free-tier versions after a real quota response. It does not enable paid billing or switch to Vertex AI.
- Every fallback reading requires explicit photo verification, including high-confidence results. Partial digits remain visible, and uncertain rechecks cannot silently clear a disagreement.
- Bounds recognition and rechecks to one 50-second deadline, with at most five model calls and per-model quota cooldowns. Both supported languages report fallback and quota-exhausted states.
- Includes the shared rental workspaces, annual expense dashboard, readable bill-text images and local photo/receipt workflows documented below.

OCR is assisted data entry, not a guarantee of the meter's final wheel. Real-photo tests still include ambiguous rotating or obscured digits. Verify the complete reading before creating a bill; no correction is invented to match history.

## WattRent 1.2.0: shared rental workspaces

- Existing `/users/{uid}` bills/settings stay available as **Personal records**. Creating a rental does not move or duplicate personal history.
- Each shared space has independent bills, settings, meter baseline and members under `/rentals/{id}`. Owners manage members/invitations/ownership, editors manage bills, viewers only read, and archived spaces are read-only. The backend verifies membership on every scoped request and again inside financial write transactions.
- Invitations are bound to an email address, expire after seven days, can be revoked, and require a verified email on acceptance. Only a SHA-256 digest of the random code is stored. The owner shares the code; the app does not automatically email invitations.
- Payment status records the verified account that marked the transfer. Repeated paid requests preserve the original marker; this is a manual transfer record, not bank verification. Older bills with no payer metadata are explicitly labeled.
- Annual reports use the full bill-year query, not the recent-history limit. Data is separated into electricity/rent/total/marked-transferred/outstanding with real missing-month gaps and cent-based aggregation. Aggregate views are not writable.
- Suspicious OCR is re-examined once with the same image and prior reading. The returned numeric observation remains visible even when implausible, with review warnings and billing validation. The system never appends digits to invent a plausible result.
- Image sharing automatically copies editable text and includes a readable bill-text image with the selected photos, so a receiving app that discards captions still receives the amounts. Receipts stay local to the account/device; they are not automatically synchronized to roommates. Meter photos associated with shared bills are available to authorized members through private signed URLs.
- Clearing personal data preserves shared memberships. Account deletion requires transferring or deleting owned spaces first. Deleting a space requires removing the other members; partial cleanup preserves the owner's retry access.

New endpoints under `/api/v1` include `/rentals`, `/rentals/accept`, `/rentals/:id/members`, `/rentals/:id/invites`, `/rentals/:id/ownership`, `/rentals/bills`, and `/reports/expenses?year=2026&rentalId=personal|all|<id>`. Existing record APIs accept an optional `rentalId` query; account APIs remain account-scoped. Shared collections are backend-only; Firestore's default deny continues to reject direct client access.

Native SVG and view capture additions require a new `1.2.0` binary. Old `1.1.0` binaries must not receive these native changes via OTA. The app does not automate bank transfers, submit bank credentials, or capture another app's screen.

### Meter register evidence

- OCR identifies whole-kWh places from the printed multipliers. A register labeled `10^4, 10^3, 10^2, 10, 1` has five integer wheels; the last wheel is not discarded because it is smaller, grey, or partly rotating.
- Complete, valid integer-digit evidence determines the numeric reading. This prevents a model from returning `3921` after explicitly observing `39210`. Unknown places are not padded with zeros.
- Partial wheels, inconsistent digit counts and uncertain observations remain reviewable numeric results. Previous readings are checks, not targets; a first reading without history is not treated as an unusually large monthly usage.
- English and Traditional Chinese are tested with the actual i18next initialization, stored language, interpolation values, and all matching translation keys. Model notes are diagnostic data, not untranslated UI warnings.

### Free-quota fallback

- The configured primary model stays unchanged. Gemini Developer API requests may fall back to `gemini-4-hydrogen`, `gemini-3-flash-preview`, then `gemini-3.1-flash-lite` only after an actual SDK HTTP `429`. These explicit versions have published free tiers; paid-only models, mutable `latest` aliases and Vertex AI are not automatic fallbacks. Hydrogen is prioritized after a real meter-photo comparison; this does not guarantee every photo is readable.
- Every model receives the same image, history, JSON schema and integer-wheel rules. All fallback observations require explicit photo verification, regardless of model-reported confidence. Changed uncertain readings remain reviewable even if recheck confidence increases. A request has at most five model calls and a shared 50-second deadline including its contextual recheck; failed rechecks preserve the first observation. Hydrogen uses its supported low-thinking setting for interactive latency.
- Quota failures are cached per model within each server instance. Provider retry metadata is respected, and daily quotas are retried no earlier than midnight Pacific time. Restarts or other instances can rediscover the limit; this is not a global remaining-quota counter.
- Responses report the model used and `fallbackUsed`. English and Traditional Chinese show a fallback notice or a specific quota-exhausted error. If every allowed model is exhausted, enter the reading manually or retry later.
- Google has no direct remaining-free-requests endpoint. Published free-tier eligibility does not guarantee this project's remaining quota or future limits; no billing upgrade is performed. A project already upgraded to paid billing follows Google's paid-tier pricing.

Sources checked 2026-12-14: [pricing](https://aistudio.google.com/docs/pricing), [rate limits](https://aistudio.google.com/docs/rate-limits), and [models](https://aistudio.google.com/docs/models). Actual limits are shown in [AI Studio](https://aistudio.google.com/rate-limit); API errors, not fixed daily estimates, control fallback.

## WattRent 1.1.0

- Newly captured meter photos are saved to the phone photo library. Gallery selections are not duplicated. Denied/failed saves have an explicit status and retry; modern Android does not request broad photo-library read access.
- Bill details support copying text, text-only sharing, and text plus the selected meter/transfer-receipt images through the system share sheet. Receiving apps decide whether they accept both text and images.
- Transfer receipts are user-selected, account/bill-scoped local attachments, not uploaded to WattRent. They can be removed and are cleaned when the bill/account/data is deleted. Android system backup is disabled. Browser attachments last only for the current page; file sharing depends on browser support.
- Analysis, confirmation, history, and bill details show the previous electricity cost and difference. Missing historical data is not treated as a zero-cost bill.
- OCR receives the previous reading, and the client rejects missing-digit/decreasing results instead of inventing a corrected number. Uncertain or unusually high readings need explicit photo verification. Meter replacement has a separate starting-reading input; unbilled old-meter usage is not silently included.

New native dependencies require a new binary: Expo Go cannot validate the native multi-image share module. Runtime version follows app version `1.1.0`; older binaries will not receive these native changes via OTA.

### Richart transfer-link investigation

Checked 2026-12-13:

- [Official Android listing](https://play.google.com/store/apps/details?id=tw.com.taishinbank.richart) identifies `tw.com.taishinbank.richart`.
- [Official Android Digital Asset Links](https://richart.tw/.well-known/assetlinks.json) associates the Richart domain with that package. This establishes domain ownership, not a transfer-page API or accepted parameters.
- [Official iOS association](https://richart.tw/.well-known/apple-app-site-association) lists two specific URL paths, not a documented generic transfer contract.
- No publicly documented, supported route for a third-party app to open and prefill the transfer screen was found in the checked official sources. The implementation does not guess private URL schemes, drive bank UI with accessibility, capture bank screens, or submit transfers. A reliable transfer-page integration needs a published bank contract or bank partnership plus device testing.

The supported flow is to make the bank transfer in Richart, then explicitly select its success screenshot as a bill attachment. No bank credentials are requested.

### Staging APK

The staging profile uses EAS `preview` environment variables, explicitly outputs APK, and increments Android versionCode. From this folder:

```powershell
eas build --platform android --profile staging
```

## Get started

1. Install dependencies

   ```bash
   npm install
   ```

2. Start the app

   ```bash
   npx expo start
   ```

In the output, you'll find options to open the app in a

- [development build](https://docs.expo.dev/develop/development-builds/introduction/)
- [Android emulator](https://docs.expo.dev/workflow/android-studio-emulator/)
- [iOS simulator](https://docs.expo.dev/workflow/ios-simulator/)
- [Expo Go](https://expo.dev/go), a limited sandbox for trying out app development with Expo

You can start developing by editing the files inside the **app** directory. This project uses [file-based routing](https://docs.expo.dev/router/introduction).

## Get a fresh project

When you're ready, run:

```bash
npm run reset-project
```

This command will move the starter code to the **app-example** directory and create a blank **app** directory where you can start developing.

## Learn more

To learn more about developing your project with Expo, look at the following resources:

- [Expo documentation](https://docs.expo.dev/): Learn fundamentals, or go into advanced topics with our [guides](https://docs.expo.dev/guides).
- [Learn Expo tutorial](https://docs.expo.dev/tutorial/introduction/): Follow a step-by-step tutorial where you'll create a project that runs on Android, iOS, and the web.

## Join the community

Join our community of developers creating universal apps.

- [Expo on GitHub](https://github.com/expo/expo): View our open source platform and contribute.
- [Discord community](https://chat.expo.dev): Chat with Expo users and ask questions.
