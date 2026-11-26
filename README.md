# Gooti

## Nostr Signer, Identities & Backup

Gooti is a browser extension for managing multiple [Nostr](https://github.com/nostr-protocol/nostr) identities and for signing events on web apps without having to give them your keys.

It implements these mandatory [NIP-07](https://github.com/nostr-protocol/nips/blob/master/07.md) methods:

```typescript
async window.nostr.getPublicKey(): string
async window.nostr.signEvent(event: { created_at: number, kind: number, tags: string[][], content: string }): Event
```

It also implements these optional methods:

```typescript
async window.nostr.nip04.encrypt(pubkey, plaintext): string
async window.nostr.nip04.decrypt(pubkey, ciphertext): string
async window.nostr.nip44.encrypt(pubkey, plaintext): string
async window.nostr.nip44.decrypt(pubkey, ciphertext): string
```

The repository is configured as monorepo to hold the extensions for Chrome and Firefox. 

[Get the Firefox extension here!](https://addons.mozilla.org/en-US/firefox/addon/gooti/) It also runs in Firefox for Android 128 or later.

[Get the Chrome extension here!](https://chromewebstore.google.com/detail/gooti/cpcnmacmpalecmijkbcajanpdlcgjpgj)

## Develop Chrome Extension

To build and run the Chrome extension from this code:

```
git clone https://github.com/sam-hayes-org/gooti-extension
cd gooti-extension
npm ci
npm run build:chrome
```

then

1. within Chrome go to `chrome://extensions`
2. ensure "developer mode" is enabled on the top right
3. click on "Load unpackaged"
4. select the `dist/chrome` folder

## Develop Firefox Extension

To build and run the Firefox extension from this code:

```
git clone https://github.com/sam-hayes-org/gooti-extension
cd gooti-extension
npm ci
npm run build:firefox
```

then

1. within Firefox go to `about://debugging`
2. click "This Firefox" on the left
3. click on "Load Temporary Add-on..."
4. select the `dist/firefox` folder

### On Firefox for Android

1. On the phone, enable USB debugging (Developer options) and, in Firefox for Android's settings, "Remote debugging via USB".
2. Connect the phone to the computer by USB.
3. Get the device id with `adb devices`.
4. Build and run:

```
npm run build:firefox
npx web-ext run -t firefox-android --adb-device <id> --firefox-apk org.mozilla.firefox --adb-remove-old-artifacts -s dist/firefox
```

Notes:

- This installs Gooti temporarily in a temporary profile. Closing Firefox on the phone ends the session, and Gooti is gone.
- `web-ext` reloads the add-on when `dist/firefox` is rebuilt.
- Over WLAN instead of USB (Android 11 or later, phone and computer on the same network): turn on "Wireless debugging" in Developer options. The first time, pair the computer: under Wireless debugging, tap "Pair device with pairing code" and run `adb pair <ip>:<pairing port>` with the code shown. Then find the phone with `adb mdns services` (the `_adb-tls-connect` line), run `adb connect <ip>:<port>`, and use that `<ip>:<port>` as the `--adb-device` id.
- `--adb-remove-old-artifacts` deletes the files that earlier runs left on the phone (`/data/local/tmp/web-ext-artifacts-*`).
- For the console and errors, open `about:debugging` in Firefox on the desktop, choose the phone, then Gooti → Inspect.

---

License: MIT (see `LICENSE`). Versions up to 1.0.0 were released under the Unlicense. Every build carries the licenses of what it ships with (`3rdpartylicenses.txt` and `licenses/`).