[![Build and Deploy Status](https://github.com/opatry/my-bookshelf/actions/workflows/build_deploy.yml/badge.svg)](https://github.com/opatry/my-bookshelf/actions/workflows/build_deploy.yml)

# My Readings

This repository is the source of a static site generator used to share the books I've read.  
Each book is rated and can be marked as a favorite.  
The content is displayed in a filterable, sortable, and paginated table.

A dedicated section for recent readings is also available for convenience.

Most of the content is written in [**`[M↓]`** Markdown](http://daringfireball.net/projects/markdown/) and served by [`nanoc`](http://nanoc.ws/).

The website is available at https://lecture.opatry.net/, hosted on [🔥 Firebase Hosting](https://firebase.google.com/products/hosting).

You can sort by multiple columns by holding the <kbd>Shift</kbd> key.

On the [Last Readings](https://lecture.opatry.net/last-readings.html) page, you can filter to show [only favorites](https://lecture.opatry.net/last-readings.html#only-favorites) (indicated by a heart icon on the right).

Alternatively, you can browse by date using the calendar.

An [RSS feed](https://lecture.opatry.net/feed.xml) is also available, for those who still believe in it!

## 🛠 Requirements & Initial Setup

```bash
$ gem install bundler
$ bundle install
$ bundle exec nanoc compile
```

This project also requires [ImageMagick](https://imagemagick.org/) for resizing and automated image processing.
It was convenient at first, but has become a bit cumbersome due to the transition from ImageMagick 6 to 7.

To avoid compatibility issues (since version 7 changed command-line names and some parameter orders), most Linux distributions remain on version 6. However, version 7 is the way forward.
On macOS, version 6 can still be installed (`brew install imagemagick@6`), but it's not a long-term option.

Version 7 was released around 2016 (see [`7.0.1-0`](https://github.com/ImageMagick/ImageMagick/releases/tag/7.0.1-0) tag or the [release archive](https://imagemagick.org/archive/releases/)).
As of 2025, this project now fully relies on version 7.
While 6.x releases are still available, they are considered legacy, which puts the project in an awkward state.

> The main website for ImageMagick can be found at [https://imagemagick.org](https://imagemagick.org). The most recent version available is 
> [ImageMagick 7.1.2-8](https://imagemagick.org/script/download.php). The source code for this software can be accessed through a 
> [repository](https://github.com/ImageMagick/ImageMagick). In addition, we maintain a legacy version of ImageMagick, 
> [version 6](https://legacy.imagemagick.org/). Read our [porting](https://imagemagick.org/script/porting.php) guide for comprehensive details
> on transitioning from version 6 to version 7.

```bash
$ brew install imagemagick@7
```

For Linux, follow the build instructions from source.

## Firebase Hosting

[Firebase CLI Reference](https://firebase.google.com/docs/cli/#install-cli-mac-linux)

### Install CLI Tools

```bash
$ npm install
```

### Deploy

```bash
$ ./node_modules/.bin/firebase deploy --only hosting
```

## Fetch Google Books convenience script

You can fetch data for a single book (it will create a new file if one doesn't exist):

```bash
./fetch_book.sh "Book Title" "Author"
```

Or process a batch from a text file, following the format:
```
title | author | rating | description
```
Each line represents a book entry.
The rating can be a number from `[1..10]` or in `X/Y` format (normalized to a 10-point scale).
Run the script without arguments for usage details.

⚠️ The Google Books API is not very accurate, and its database is incomplete.
Always verify results and logs.

Covers in particular are often poor. You can find better alternatives using Google Images or Amazon links in the logs.

This script requires a `GOOGLE_BOOKS_API_KEY` environment variable, which can be created in the Credentials section of the Google Cloud Platform console.

### Google Books API Auth

Uses OAuth 2.0 or an API key.

See https://developers.google.com/books/docs/v1/using

Add credentials (Web type, allowing redirect URI customization and port specification):
- https://console.cloud.google.com/apis/credentials?project=<MY_PROJECT>

Store the resulting JSON file in the project's resources.

Enable the Google Books API:
- https://console.cloud.google.com/apis/library?project=<MY_PROJECT>&q=books%20api

or directly:
- https://console.cloud.google.com/apis/library/books.googleapis.com?project=<MY_PROJECT>

API Reference:
- https://developers.google.com/books/docs/v1/reference/?apix=true


## Notifications

A new book in `content/book/` triggers push notifications, over two independent transports, to
subscribers of the web app (this site, installed as a PWA) and of the mobile app (« Lectures »).

### CI side (this repo)

Every push to `main` runs `scripts/notify.mjs` as a step of
[`.github/workflows/build_deploy.yml`](.github/workflows/build_deploy.yml):

1. **Classify** the pushed commit range: only files under `content/book/` matter, and only
   transitions do — a `rating` (1–10) or a `read_date` appearing where there was none becomes a
   `read` event, an `ongoing: true` flipping on becomes an `ongoing` event. Edits (re-ratings,
   re-dates, renames) stay silent.
2. **Build one payload**: `{v:"1", shelf:"olivier", events:[{event, isbn, title, author, read_date?, cover?, link?, detail?}]}`,
   sorted by `read_date` desc, nulls last by title. The urls ride the published
   `api/v1/books.json`, so clients never reconstruct site paths themselves.
3. **Send once per run** — a data-only FCM topic message, and the same JSON body web-pushed to
   every registered browser endpoint.
4. **Stamp the guard**: the pushed sha is written to Firestore (database `webpush`, document
   `state/notify-olivier`) so a workflow re-run never re-notifies. Delete that document to
   re-arm a batch deliberately.

### Consumers

- **PWA (this site)** — `content/sw.js.erb` (served as `/sw.js`) receives the `push` events and
  renders the notifications; `content/static/push.js.erb` powers the home-page bell toggle
  (`Notification.requestPermission()`, then `pushManager.subscribe()` with this shelf's VAPID
  public key). The browser POSTs the fresh subscription straight to the Firestore REST API:
  `firestore.webpush.rules` allow a shape-checked `create` under `webpush/olivier/subscribers`
  and nothing else — no read, no update — so the registry needs no credentials to feed and is
  not publicly readable. Dead endpoints are pruned by CI when a send returns 404/410. On iOS,
  notifications require the home-screen installed web app (iOS 16.4+).
- **Mobile app** — a separate codebase (`book-reading-android`, two flavors of one app)
  subscribes to the FCM topic `olivier-reads` (debug builds hear `olivier-reads-test` instead,
  so console/curl traffic never reaches a release phone), renders title and body from the same
  payload, and opens the book's detail screen on tap.
- A device carrying both the PWA and the app gets both notifications, by design — each surface
  subscribes independently, and CI does not dedup between them.

### Secrets

GitHub Actions → this repository → Settings → Secrets and variables → Actions. Names only:

| Secret | What it is |
| --- | --- |
| `VAPID_PRIVATE_KEY` | private half of this shelf's VAPID P-256 key pair |
| `NOTIFY_GOOGLE_APPLICATION_CREDENTIALS_BASE64` | base64 of the `shelf-notify` service-account JSON key |

The VAPID **public** half is not a secret: it is committed here
(`firebase.vapid_public_key` in `nanoc.yaml`) and compiled into the shipped PWA scripts, because
browsers hand it to the push service at subscribe time as the declaration of *who may push to
me*. Only the private half can sign the JWT every send carries, so guard it like a password.

**Generating the VAPID pair** (once per shelf):

```bash
npm i web-push
node -e "console.log(require('web-push').generateVAPIDKeys())"
```

Set `privateKey` as the repository secret, put `publicKey` into `nanoc.yaml`, and land the two
together — until the new public key is deployed, sends fail verification for every subscriber
(logged per endpoint, never fatal). Rotating: regenerate, update both, then delete the stale
`webpush/olivier/subscribers` docs by hand — old subscriptions 403 forever, and only 404/410 are
auto-pruned.

**Generating the notify service-account key**: `shelf-notify@opatry-website.iam.gserviceaccount.com`
holds the Cloud Messaging API Admin and Datastore User roles on the `opatry-website` project.

```bash
gcloud iam service-accounts keys create key.json \
  --iam-account=shelf-notify@opatry-website.iam.gserviceaccount.com --project opatry-website
base64 < key.json    # the one-liner that goes into the repository secret
```

**Where the values live**: Actions secrets are write-only — never readable back through the UI or
the API — so keep a copy outside GitHub, in a password manager, the day you generate them. To
replace rather than recover a JSON key, re-issue it, update the secret in both shelf repos, then:

```bash
gcloud iam service-accounts keys list --iam-account=shelf-notify@opatry-website.iam.gserviceaccount.com --project opatry-website
gcloud iam service-accounts keys delete <KEY_ID> --iam-account=shelf-notify@opatry-website.iam.gserviceaccount.com
```

Only `USER_MANAGED` rows are your credentials; `SYSTEM_MANAGED` ones are Google-owned signing
material, not deletable, nothing to vault. `VAPID_SUBJECT` is not a secret: it is a plain
workflow env var carrying this site's url as the push services' abuse contact.
