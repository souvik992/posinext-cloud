# Website Analytics

Open **Website Analytics** in the existing PosiNext Cloud Hub administration panel and use **Settings** to configure data sources. The Hub uses its existing admin key for every report and settings request. The public website's Blog CMS is independent of this feature.

## Hub environment

Set server variables in `/etc/posinext-cloud.env`. The existing systemd service runs as `posinextcloud`. Keep the Google service account JSON in a dedicated directory outside the checkout and web roots. A root-owned file readable by the service group works with the existing service sandbox.

| Variable | Purpose |
| --- | --- |
| `HUB_GOOGLE_ANALYTICS_CREDENTIALS` | Absolute path to a Google service account JSON file. Required for GA4 and Search Console reporting. |
| `HUB_ANALYTICS_CACHE_SECONDS` | Historical report and connection-check cache in seconds. Defaults to 300. Allowed range is 60–3,600. Realtime is cached for 55 seconds and the dashboard polls every 60 seconds. |
| `HUB_GA4_MEASUREMENT_ID` | Optional initial website measurement ID, such as `G-…`. |
| `HUB_GA4_PROPERTY_ID` | Optional initial numeric GA4 property ID. |
| `HUB_GA4_PORTAL_MEASUREMENT_ID` | Optional separate portal web stream in the same GA4 property. Uses the website measurement ID when unset. |
| `HUB_GA4_REALTIME_STREAM_ID` | Optional numeric web stream ID for website-only Realtime. Pair with a separate portal stream when the property contains both. |
| `HUB_SEARCH_CONSOLE_PROPERTY` | Optional initial verified property, such as `sc-domain:posinext.com` or `https://posinext.com/`. |
| `HUB_CLARITY_PROJECT_ID` | Optional initial public Clarity project ID. |

The Hub saves the four editable IDs and properties in its existing SQLite `setting` table. Once saved, those settings take precedence over their environment defaults. There is no database migration. Credentials and Google access tokens stay in the Hub process and never appear in setting rows or API responses. Public tracking configuration returns only public tag IDs.

## Google Analytics 4

1. Create or use a GA4 property, set its reporting timezone to India and add a web stream for `https://posinext.com`. Use a second web stream in the same property if Realtime should cover the public website independently of portal registration.
2. Enable **Google Analytics Data API** in the Google Cloud project. Create a service account, grant its email **Viewer** access in the GA4 property and place its JSON key on the Hub host. Point the environment variable at that file and restart the Hub.
3. In the Hub, save the web stream's **Measurement ID** and the **numeric Property ID**. If using two streams, set the portal measurement and website realtime stream variables.
4. Turn off Enhanced Measurement for the streams configured here to prevent duplicate page views and automatic capture of form inputs, outbound URLs or searches. Disable user-provided data collection for those tags. The tracker sends a canonical page URL and limits manual campaign fields to predefined marketing values. **DebugView** or **Realtime** can verify the tag after consent.
5. Mark `demo_request`, `trial_signup` and `contact_form_submit` as GA4 key events. The dashboard counts these three events as conversions. `trial_signup` measures verified registration for the trial offer. Device-side activation occurs separately. `signup_completed` is a funnel step and stays outside the conversion total. Key-event rates reflect the key events configured in the property. GA4 applies key-event designation to future events.

The Realtime API exposes aggregate pages, countries and devices. Source, browser and landing-page reports use historical data. For pages, landing sessions show entrances and the GA4 core reporting API does not provide exits. Some low-volume rows may be withheld or sampled by Google. Coverage depends on consent and ad blocking. Portal tracking requires consent previously granted on the public website. [GA4 Data API quickstart](https://developers.google.com/analytics/devguides/reporting/data/v1/quickstart) · [Realtime schema](https://developers.google.com/analytics/devguides/reporting/data/v1/realtime-api-schema) · [Core schema](https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema)

## Search Console

1. Verify the domain or URL prefix in Search Console and enable **Google Search Console API** in the same Google Cloud project.
2. Grant the service account email access in the verified property's **Users and permissions** settings.
3. Save the exact property name in the Hub. **Search Console** uses finalized Web search data and Pacific dates. Recent days can be incomplete, and Google limits detailed results to top rows. [Authorize Search Console requests](https://developers.google.com/webmaster-tools/v1/how-tos/authorizing) · [Search Analytics query](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)

## Microsoft Clarity

1. Create a Clarity project for `https://posinext.com`, enable **Consent Mode**, and select **Strict** masking. Confirm the public privacy notice reflects your provider settings and retention practices.
2. Save the project ID in the Hub. The public site loads the official tag after opt-in on canonical pages with no query or fragment. The portal, Hub, and Blog CMS do not load Clarity.
3. Use **Open Clarity project** to verify installation and inspect recordings, heatmaps, rage clicks and dead clicks in Clarity. The Hub can confirm the project ID is configured. Installation and data collection are verified in Clarity. [Clarity consent management](https://learn.microsoft.com/en-us/clarity/setup-and-installation/consent-management)

## Deployment and verification

1. Release the Hub changes first. On the Hub server, run `sudo posinext-cloud-update` after the changes land on the Hub release branch used by that updater (main).
2. Release the `saas-portal` changes through its existing website and portal workflows. Run `sudo posinext-site-update --force` to rebuild the site immediately. After the portal release is published, run `sudo posinext-cloud-update` to fetch it.
3. Set the environment variables, run `sudo systemctl restart posinext-cloud`, then use the Hub's Analytics Settings to save the IDs and verify both Google connections. The public configuration route is `https://portal.posinext.com/v1/website/tracking`.
4. In a fresh browser, verify that declining loads neither provider. Opt in, view a pricing page, then complete a demo request, contact enquiry and verified registration on test properties. Confirm counts and timestamps in GA4 Realtime, and check historical reports once Google processes the data. Use Clarity's project dashboard and the Hub's separate Search Console tab to verify those integrations.

The world map uses bundled public-domain [Natural Earth 1:110m boundaries](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/110m-admin-0-countries/). It requires no map API or subscription.
