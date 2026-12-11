# dmi-engine-wisdom-panel-integration

DMI Engine integration NestJS Module for Wisdom Panel

## Development

To use this module in another project while developing, [yalc](https://github.com/wclr/yalc) can be used.

From the root of this project run:

````bash
npm run dev
````
This will publish `@nominal-systems/dmi-engine-wisdom-panel-integration` in the yalc store, watch for changes and build/publish on change.

To use it from another project, run:

````bash
yalc add @nominal-systems/dmi-engine-wisdom-panel-integration
````

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `WISDOM_PANEL_STUCK_KIT_HOURS` | `36` | Hours a result set can wait for its kit's report before it is logged as stuck: at most once a day per kit and worker process, and again after a restart, since the time of the last warning is only kept in memory. Until the report is ready the result set is left unacknowledged and retried on every poll, unless `WISDOM_PANEL_STUCK_KIT_ACK_HOURS` is reached. Anything but a positive number (empty, `0`, a typo) falls back to `36`. |
| `WISDOM_PANEL_STUCK_KIT_ACK_HOURS` | `504` (3 weeks) | A result set whose kit is still in `generating-report` that many hours after the later of the result set's creation and the kit's last stage change is acknowledged without delivering a result, so it leaves Wisdom's unacknowledged queue instead of coming back on every poll. The acknowledgement cannot be undone and the result is never delivered; each one is logged with the `[STUCK-ACK]` prefix. Values below `WISDOM_PANEL_STUCK_KIT_HOURS` + 24 are raised to it, so a kit is always reported as stuck before it is acknowledged. `0` turns it off; any other value that is not a positive number falls back to `504`. |
| `WISDOM_PANEL_TOKEN_INVALIDATION_COOLDOWN_MS` | `300000` | Minimum time between two invalidations of the cached Wisdom token in one engine process. A 401 drops the cached token so the next call logs in again; a 401 within this window of the previous invalidation leaves the token in place, so a token Wisdom keeps rejecting costs at most one login per window instead of one per call. Anything but a positive number falls back to `300000` (5 minutes). |
| `WISDOM_PANEL_LOGIN_FAILURE_BACKOFF_MS` | `30000` | Time after a failed Wisdom login during which every call gets that same error without calling `/oauth/token` again, in one engine process and per account. A failing `/oauth/token` (bad credentials, a 5xx, a timeout, a malformed response) thus costs at most one login per window instead of one per call. Calls keep failing until the window ends, even if Wisdom accepts logins again sooner; a poll's quick retries (5 s and 20 s after the first attempt with the queue settings in `dmi-engine`) fall inside it, so a poll whose login fails waits for its next run, unless a retry runs in another engine process, which has its own window. Testing the integration still calls `/oauth/token` during the window, and a successful test does not end it. Anything but a positive number falls back to `30000` (30 seconds). |

## Feature flags

Some behaviour in this module is gated behind feature flags. The module does **not** ship a
feature-flag provider of its own — the host application injects one through
`WisdomPanelModule.register()`:

```ts
WisdomPanelModule.register({
  featureFlagProvider: myFeatureFlagProvider, // provides FEATURE_FLAG_PROVIDER
})
```

If no provider is supplied every flag evaluates to `false` and the gated code paths stay off.
This is deliberate: a provider declared here would shadow the one the host already exposes and
boot a second Statsig SDK instance.

### Available flags

| Flag | Default | Description |
| --- | --- | --- |
| `dmi_wisdom_panel_activated_kit_recovery` | off | When the Wisdom Panel API rejects an order with `422` because the kit is already activated, look the kit up and recover the order if the existing activation matches the pet being submitted. The requisition form is then retrieved with `GET /api/voyager/pet`, which requires the `voyager_pet_id` sent at activation: a `422` there means the kit belongs to a different patient and the recovery is aborted, while any other failure still recovers the order without a manifest. If the kit belongs to a different pet, or no activated kit is found, the `422` is propagated as before. |

Flags are evaluated with `clinicId` (the integration's `hospitalNumber`) and `integrationId`, so
rules can target a specific clinic.

### Providers

- **`StatsigFeatureFlagProvider`** — resolves flags against Statsig. Inside the DMI Engine the host
  supplies its own Statsig-backed provider, so this one is only needed when running this module
  standalone.
- **`EnvFeatureFlagProvider`** — resolves flags from environment variables. Intended for local
  development.

| Variable | Applies to | Description |
| --- | --- | --- |
| `WISDOM_PANEL_ACTIVATED_KIT_RECOVERY` | `EnvFeatureFlagProvider` only | Set to `true` to enable the flag above. Has no effect when the host injects a different provider — which is the case in the DMI Engine, where the flag is controlled from Statsig. |
