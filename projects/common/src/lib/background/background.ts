/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  BackgroundCommon,
  BackgroundRequestMessage,
  PromptResponseMessage,
  IndexPromptResponseMessage,
  PromptResponse,
  IndexPromptResponse,
} from './background-common';
import browser from 'webextension-polyfill';
import { Buffer } from 'buffer';
import {
  BrowserSessionData,
  Identity_DECRYPTED,
} from '../services/storage/types';
import { NostrHelper } from '../helpers/nostr-helper';
import {
  BUNKER_DID_NOT_ANSWER,
  BUNKER_NOT_CONNECTED,
  BunkerCallOptions,
  DESKTOP_DID_NOT_ANSWER,
  DESKTOP_DISCONNECTED,
  DESKTOP_NOT_ALLOWED,
  DESKTOP_RETIRED_KEY,
  bunkerNip04Decrypt,
  bunkerNip04Encrypt,
  bunkerNip44Decrypt,
  bunkerNip44Encrypt,
  bunkerSignEvent,
  checkGootiDesktop,
  connectGootiDesktop,
} from '../nip46/client';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { browserCode, newDeviceId } from '../backup/device';
import { bytesToHex, hexToBytes } from '../backup/state';
import { deviceName } from '../services/storage/related/devices';
import {
  bunkerSiteQuestion,
  describePermissionRequest,
  isConsequenceMethod,
  isUnrememberedSign,
  PermissionCardSnapshot,
} from './permission-card';
import { isNip07Method } from '../models/nostr';
import { identityForSite } from '../sites/binding';
import { identityPubkey, readIdentityColor } from '../identity/appearance';
import { recordHasVault } from '../services/storage/retire-account-sync';
import {
  ActivityDraft,
  ActivityStore,
  UNLOCK_DISMISSED,
  activityOutcome,
  recordActivity,
} from '../activity/log';
import { GOOTI_META_DATA_KEY } from '../services/storage/types';
import { GootiPages, defaultGootiPages } from './gooti-pages';

function publicKeyOf(identity: Identity_DECRYPTED): string {
  if (identity.pubkey) {
    return identity.pubkey;
  }
  if (identity.privkey) {
    return NostrHelper.pubkeyFromPrivkey(identity.privkey);
  }
  throw new Error('Identity has no public key.');
}

/** Public key and stored color for the prompt's identity row. Both are public. */
function signerQuery(identity: Identity_DECRYPTED): string {
  const parts: string[] = [];
  try {
    parts.push(`pk=${identityPubkey(identity)}`);
  } catch {
    // The row still shows the nick when this identity has no public key.
  }
  const color = readIdentityColor(identity.color);
  if (color) {
    parts.push(`color=${encodeURIComponent(color)}`);
  }
  return parts.length > 0 ? `&${parts.join('&')}` : '';
}

const BUNKER_CALLS = new Set<BackgroundRequestMessage['method']>([
  'signEvent',
  'nip04.encrypt',
  'nip04.decrypt',
  'nip44.encrypt',
  'nip44.decrypt',
]);

function permissionPromptKey(req: BackgroundRequestMessage): string {
  if (req.method === 'signEvent') {
    const kind = req.params?.kind;
    return `${req.host}\n${req.method}\n${typeof kind === 'number' ? kind : ''}`;
  }
  return `${req.host}\n${req.method}`;
}

/**
 * A Desktop only identity with this browser's own key, once Gooti Desktop allowed it. Before that
 * (or for any other identity) the identity as stored, with the shared key if backup brought one.
 */
export function withBrowserKey(
  session: BrowserSessionData,
  identity: Identity_DECRYPTED,
): Identity_DECRYPTED {
  const device = session.backupState?.device;
  if (
    !identity.bunker ||
    !device?.browserKey ||
    !(device.desktopAllowed ?? []).includes(identity.pubkey) ||
    !heldByGootiDesktop(session, identity)
  ) {
    return identity;
  }
  return { ...identity, bunker: { ...identity.bunker, clientSecretKey: device.browserKey } };
}

/** Where the popup reads how connecting to Gooti Desktop goes. Not secret; outside the vault. */
export const DESKTOP_PAIRING_KEY = GOOTI_META_DATA_KEY.desktopPairing;

export interface DesktopPairing {
  state: 'waiting' | 'done' | 'refused' | 'failed';
  /** This browser's code, also shown in Gooti Desktop. */
  code: string;
  at: number;
  reason?: string;
}

async function setPairing(pairing: DesktopPairing): Promise<void> {
  try {
    await browser.storage.local.set({ [DESKTOP_PAIRING_KEY]: pairing });
  } catch {
    // Only the popup's note depends on it.
  }
}

async function forgetDesktopAllowance(
  common: Pick<BackgroundCommon, 'getBrowserSessionData' | 'saveBackupDevice'>,
): Promise<void> {
  const session = await common.getBrowserSessionData();
  const device = session?.backupState?.device;
  if (!device?.browserKey) {
    return;
  }
  await common.saveBackupDevice({ ...device, desktopAllowed: [] });
  await setPairing({
    state: 'refused',
    code: browserCode(getPublicKey(hexToBytes(device.browserKey))),
    at: Date.now(),
  });
}

/** A check at most this often: opening the popup again and again sends no flood of pings. */
const DESKTOP_CHECK_MS = 60_000;
let lastDesktopCheck = 0;

/**
 * When the popup opens on an allowed browser: does Gooti Desktop still accept its key? A ping to
 * one allowed identity. Disconnected there: forget the allowance, and the popup says so with
 * "Connect again". Not running, or another error: nothing changes.
 */
export async function checkThisBrowser(
  common: Pick<BackgroundCommon, 'getBrowserSessionData' | 'saveBackupDevice'>,
  now = Date.now(),
  check: typeof checkGootiDesktop = checkGootiDesktop,
  forget: typeof forgetDesktopAllowance = forgetDesktopAllowance,
): Promise<void> {
  // A clock that went back checks again.
  if (now >= lastDesktopCheck && now - lastDesktopCheck < DESKTOP_CHECK_MS) {
    return;
  }
  const session = await common.getBrowserSessionData();
  const device = session?.backupState?.device;
  if (!session || !device?.browserKey) {
    return;
  }
  const allowed = device.desktopAllowed ?? [];
  const identity = session.identities
    .map((id) => session[`identity_${id}`])
    .find(
      (item): item is Identity_DECRYPTED =>
        !!item?.bunker && allowed.includes(item.pubkey) && heldByGootiDesktop(session, item),
    );
  if (!identity?.bunker) {
    return;
  }
  lastDesktopCheck = now;
  try {
    await check(device.browserKey, identity.bunker);
  } catch (error) {
    if (error instanceof Error && error.message === DESKTOP_DISCONNECTED) {
      await forget(common);
    }
  }
}

/**
 * "Connect again" in the notice window, after a site's request failed: asks Gooti Desktop again,
 * with a new key when it disconnected this one. Returns the code both sides show.
 */
async function connectAgain(common: BackgroundCommon, fresh: boolean): Promise<{ code: string } | undefined> {
  const session = await common.getBrowserSessionData();
  if (!session?.backupState) {
    return undefined;
  }
  const device = session.backupState.device ?? { id: newDeviceId() };
  let key = device.browserKey;
  let refused = false;
  try {
    const stored = await browser.storage.local.get(DESKTOP_PAIRING_KEY);
    refused = (stored[DESKTOP_PAIRING_KEY] as DesktopPairing | undefined)?.state === 'refused';
  } catch {
    // Without it, the key stays unless the notice said disconnected.
  }
  if (!key || fresh || refused) {
    key = bytesToHex(generateSecretKey());
    await common.saveBackupDevice({ ...device, browserKey: key, desktopAllowed: [] });
  }
  void connectThisBrowser(common);
  return { code: browserCode(getPublicKey(hexToBytes(key))) };
}

let pairingRun: Promise<void> | undefined;

/**
 * Asks Gooti Desktop to allow this browser's own key for each Desktop only identity it does not
 * allow yet: the first waits for Allow on the desktop, the others follow at once. Runs here, not
 * in the popup, so closing the popup does not stop it. Only the popup starts it, right after the
 * user did something in this browser (`docs/DESIGN-browser-keys.md` in gooti-desktop).
 */
export function connectThisBrowser(common: BackgroundCommon): Promise<void> {
  pairingRun ??= runPairing(common).finally(() => {
    pairingRun = undefined;
  });
  return pairingRun;
}

async function runPairing(common: BackgroundCommon): Promise<void> {
  const session = await common.getBrowserSessionData();
  const device = session?.backupState?.device;
  if (!session || !device?.browserKey) {
    return;
  }
  const code = browserCode(getPublicKey(hexToBytes(device.browserKey)));
  const name = deviceName(device);
  const waiting = session.identities
    .map((id) => session[`identity_${id}`])
    .filter((identity): identity is Identity_DECRYPTED => !!identity?.bunker && heldByGootiDesktop(session, identity))
    .filter((identity) => !(device.desktopAllowed ?? []).includes(identity.pubkey));
  for (const identity of waiting) {
    await setPairing({ state: 'waiting', code, at: Date.now() });
    try {
      await connectGootiDesktop(device.browserKey, identity.bunker as NonNullable<Identity_DECRYPTED['bunker']>, name);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message === DESKTOP_DISCONNECTED) {
        await forgetDesktopAllowance(common);
      } else {
        await setPairing({ state: 'failed', code, at: Date.now(), reason: message || 'Gooti Desktop did not answer.' });
      }
      return;
    }
    const latest = (await common.getBrowserSessionData())?.backupState?.device;
    if (!latest || latest.browserKey !== device.browserKey) {
      return;
    }
    await common.saveBackupDevice({
      ...latest,
      desktopAllowed: [...new Set([...(latest.desktopAllowed ?? []), identity.pubkey])],
    });
  }
  if (waiting.length > 0) {
    await setPairing({ state: 'done', code, at: Date.now() });
  }
}

function connectedBunker(identity: Identity_DECRYPTED): {
  clientSecretKey: string;
  bunker: NonNullable<Identity_DECRYPTED['bunker']>;
} {
  const clientSecretKey = identity.bunker?.clientSecretKey;
  if (!identity.bunker || !clientSecretKey) {
    throw new Error(BUNKER_NOT_CONNECTED);
  }
  return { clientSecretKey, bunker: identity.bunker };
}

/**
 * Gooti Desktop holds this identity's key: the identity was connected with a Gooti Desktop link,
 * or backup carries its bunker pointer with a custody time. The backup check covers sessions
 * stored before the flag existed. Such requests name the site and wait for the desktop's own
 * approval time, and this browser does not ask first.
 */
export function heldByGootiDesktop(
  session: BrowserSessionData,
  identity: Identity_DECRYPTED,
): boolean {
  if (identity.privkey || !identity.bunker) {
    return false;
  }
  if (identity.bunker.gootiDesktop) {
    return true;
  }
  const row = session.backupState?.document.identities.find(
    (item) => item.pubkey === identity.pubkey && item.deletedAt === undefined,
  );
  return (
    row?.custodyAt !== undefined &&
    row.bunker !== undefined &&
    row.bunker.pubkey === identity.bunker.pubkey
  );
}

function bunkerCallOptions(
  session: BrowserSessionData,
  identity: Identity_DECRYPTED,
  host: string,
): BunkerCallOptions | undefined {
  if (!heldByGootiDesktop(session, identity)) {
    return undefined;
  }
  return { desktop: usableHost(host) ? { site: host } : {} };
}

/**
 * A bunker identity: the bunker decides on every sign, encrypt, and decrypt. Linking the site to
 * the identity was the site question, so this browser asks only before a deletion or an erase,
 * and not even then for Gooti Desktop, which sees the site and asks itself.
 */
function bunkerDecides(
  identity: Identity_DECRYPTED,
  method: BackgroundRequestMessage['method'],
): boolean {
  return !identity.privkey && !!identity.bunker?.clientSecretKey && BUNKER_CALLS.has(method);
}

export interface BunkerForwarder {
  signEvent: typeof bunkerSignEvent;
  nip04Encrypt: typeof bunkerNip04Encrypt;
  nip04Decrypt: typeof bunkerNip04Decrypt;
  nip44Encrypt: typeof bunkerNip44Encrypt;
  nip44Decrypt: typeof bunkerNip44Decrypt;
}

const defaultBunkerForwarder: BunkerForwarder = {
  signEvent: bunkerSignEvent,
  nip04Encrypt: bunkerNip04Encrypt,
  nip04Decrypt: bunkerNip04Decrypt,
  nip44Encrypt: bunkerNip44Encrypt,
  nip44Decrypt: bunkerNip44Decrypt,
};

const localActivity: ActivityStore = {
  async get() {
    const stored = await activityArea().get(GOOTI_META_DATA_KEY.activity);
    return stored[GOOTI_META_DATA_KEY.activity];
  },
  async set(entries) {
    await activityArea().set({ [GOOTI_META_DATA_KEY.activity]: entries });
  },
};

function activityArea(): {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
} {
  const local = (globalThis as { chrome?: { storage?: { local?: {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
  } } } }).chrome?.storage?.local;
  if (!local) {
    throw new Error('Activity storage is unavailable.');
  }
  return local;
}

async function noteActivity(
  debug: (message: string, level?: 'error') => void,
  draft: ActivityDraft,
): Promise<void> {
  try {
    await recordActivity(localActivity, draft);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    debug(`Activity was not stored: ${detail}`, 'error');
  }
}

function usableHost(host: unknown): host is string {
  return typeof host === 'string' && host.length > 0 && !/\s/.test(host) && !host.includes('/');
}

/** A vault with no unlocked session shows a lock on the toolbar icon. */
function watchToolbarLock(): void {
  void applyToolbarLock();
  try {
    browser.storage.onChanged.addListener((changes, area) => {
      if (
        area === 'session' ||
        (area === 'local' &&
          (changes['version'] || changes['salt'] || changes['canary'] || changes['vaultHash']))
      ) {
        void applyToolbarLock();
      }
    });
  } catch {
    // Unit tests have no storage events.
  }
  try {
    // Browser startup clears the session, so the worker has to set the lock itself.
    browser.runtime.onStartup.addListener(() => {
      void applyToolbarLock();
    });
  } catch {
    // Unit tests have no startup event.
  }
}

async function applyToolbarLock(): Promise<void> {
  try {
    if (typeof browser.action?.setIcon !== 'function') {
      return;
    }
    const session = await browser.storage.session.get('vaultPassword');
    const local = await browser.storage.local.get(['version', 'salt', 'canary', 'vaultHash']);
    const locked = recordHasVault(local) && typeof session['vaultPassword'] !== 'string';
    // Firefox caches toolbar images for this add-on id. A new filename is a new image.
    const lockedIcon = /\bFirefox\//.test(navigator.userAgent)
      ? 'gooti-locked-ff.png'
      : 'gooti-locked.png';
    const icon = locked ? lockedIcon : 'gooti-with-bg.png';
    await browser.action.setIcon({
      path: {
        16: icon,
        32: icon,
        48: icon,
        128: icon,
      },
    });
  } catch {
    // The toolbar icon is optional.
  }
}

/** Which bunker did not answer, from the client's error. */
/**
 * Why a request failed in a way the site may not show: the bunker or Gooti Desktop did not answer,
 * or Gooti Desktop disconnected this browser or has not allowed it yet.
 */
type SilentFailure = 'desktop' | 'bunker' | 'disconnected' | 'allow';

function bunkerSilence(error: unknown): SilentFailure | undefined {
  const message = error instanceof Error ? error.message : '';
  if (message === DESKTOP_DID_NOT_ANSWER) {
    return 'desktop';
  }
  if (message === BUNKER_DID_NOT_ANSWER) {
    return 'bunker';
  }
  if (message === DESKTOP_DISCONNECTED) {
    return 'disconnected';
  }
  if (message === DESKTOP_NOT_ALLOWED) {
    return 'allow';
  }
  return undefined;
}

/** At most one notice window per kind of failure in this time. */
export const SILENCE_NOTICE_MS = 5 * 60_000;
/** Disconnected and not allowed are one kind: both mean this browser cannot sign there. */
const lastSilenceNotice = new Map<'desktop' | 'bunker' | 'browser', number>();

/** For tests. */
export function forgetSilenceNotices(): void {
  lastSilenceNotice.clear();
}

/**
 * A small window saying why a site's request failed, since the site may not show the error. For
 * this browser and Gooti Desktop it names the site and the identity, and offers to connect again.
 */
function showSilenceNotice(
  pages: GootiPages,
  which: SilentFailure,
  host?: string,
  nick?: string,
): void {
  if (pages.asTabs) {
    // A tab that opens by itself on a phone is worse than the site's error; Activity has the reason.
    return;
  }
  const now = Date.now();
  const kind = which === 'disconnected' || which === 'allow' ? 'browser' : which;
  const last = lastSilenceNotice.get(kind);
  if (last !== undefined && now - last < SILENCE_NOTICE_MS) {
    return;
  }
  lastSilenceNotice.set(kind, now);
  const query = new URLSearchParams({ notice: which });
  if (kind === 'browser') {
    query.set('host', host ?? '');
    query.set('nick', nick ?? '');
  }
  void (async () => {
    try {
      await browser.windows.create({
        url: `prompt.html?${query.toString()}`,
        type: 'popup',
        width: 375,
        // The browser notices name the site and have a second button.
        height: kind === 'browser' ? 460 : 320,
        focused: true,
      });
    } catch {
      // The site still gets the error, and Activity has the reason.
    }
  })();
}

export const initializeBackground = (
  backgroundCommon: BackgroundCommon,
  forwarder: BunkerForwarder = defaultBunkerForwarder,
  pages: GootiPages = defaultGootiPages(backgroundCommon),
) => {
  watchToolbarLock();

  const openPrompts = new Map<
    string,
    {
      resolve: (response: PromptResponse) => void;
      reject: (reason?: any) => void;
    }
  >();

  const openIndexPrompts = new Map<
    string,
    {
      resolve: (response: IndexPromptResponse) => void;
      reject: (reason?: any) => void;
    }
  >();

  // One unlock window for every caller that arrives while it is open.
  // Closing it without an identity fails those callers once.
  let pendingUnlock: Promise<void> | null = null;

  // One permission window per host and method while it is open.
  // Sign, encrypt, and decrypt from one site share a card instead.
  const pendingPermissions = new Map<string, Promise<PromptResponse>>();

  interface CardItem {
    req: BackgroundRequestMessage;
    resolve: (response: PromptResponse) => void;
    reject: (reason?: unknown) => void;
  }

  interface LiveCard {
    id: string;
    key: string;
    bunker: boolean;
    nick: string;
    host: string;
    session: BrowserSessionData;
    identity: Identity_DECRYPTED;
    items: CardItem[];
    shown: number;
    revision: number;
    ready: boolean;
    closed: boolean;
    settling: boolean;
    /** The tab of the site that asked first, shown again when a card tab closes. */
    siteTabId?: number;
  }

  const liveCards = new Map<string, LiveCard>();
  const openCards = new Map<string, LiveCard>();

  // One writer at a time, for every host. A write reads the whole site list and writes it back, so
  // two hosts that write together would overwrite each other's row.
  const SITE_WRITES = 'sites';
  const siteWrites = new Map<string, Promise<void>>();
  const enqueueSiteWrite = (
    host: string,
    identity: Identity_DECRYPTED,
    replace: boolean,
  ): Promise<void> => {
    const previous = siteWrites.get(SITE_WRITES) ?? Promise.resolve();
    const run = previous.then(() => backgroundCommon.saveSiteBinding(host, identity, replace));
    siteWrites.set(
      SITE_WRITES,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  };

  const enqueueSiteClear = (host: string): Promise<void> => {
    const previous = siteWrites.get(SITE_WRITES) ?? Promise.resolve();
    const run = previous.then(() => backgroundCommon.clearSiteBinding(host));
    siteWrites.set(
      SITE_WRITES,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  };

  const openUnlockWindow = (host: string, siteTabId?: number): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
      const id = crypto.randomUUID();
      openIndexPrompts.set(id, {
        resolve: () => resolve(),
        reject,
      });
      const popupUrl = browser.runtime.getURL(
        `index.html?source=background&id=${id}&host=${encodeURIComponent(host)}`,
      );
      backgroundCommon.debug(
        `Opening extension window from background: ${popupUrl}`,
      );

      pages
        .open({
          id,
          url: popupUrl,
          width: 475,
          height: 600,
          siteTabId,
          // A closed tab answers like the window does when it closes: bound or dismissed.
          onClosed: () => {
            const indexPrompt = openIndexPrompts.get(id);
            if (!indexPrompt) {
              return;
            }
            openIndexPrompts.delete(id);
            void backgroundCommon.getBrowserSessionData().then(
              (session) => {
                if (identityForSite(session, host)) {
                  indexPrompt.resolve('unlocked');
                } else {
                  backgroundCommon.debug('Unlock tab closed before this site had an identity.');
                  indexPrompt.reject(new Error(UNLOCK_DISMISSED));
                }
              },
              (error: unknown) => indexPrompt.reject(error),
            );
          },
        })
        .catch((error: unknown) => {
          openIndexPrompts.delete(id);
          const detail = error instanceof Error ? error.message : 'unknown';
          backgroundCommon.debug(`Error creating window: ${detail}`, 'error');
          reject(error);
        });
    });
  };

  const waitForUnlock = (host: string, siteTabId?: number): Promise<void> => {
    if (pendingUnlock) {
      return pendingUnlock;
    }

    const settled = openUnlockWindow(host, siteTabId).finally(() => {
      if (pendingUnlock === settled) {
        pendingUnlock = null;
      }
    });
    pendingUnlock = settled;
    return settled;
  };

  const askPermission = (
    browserSessionData: BrowserSessionData,
    identity: Identity_DECRYPTED,
    req: BackgroundRequestMessage,
    bunkerAsk = false,
    siteTabId?: number,
  ): Promise<PromptResponse> => {
    const key = permissionPromptKey(req);
    const existing = pendingPermissions.get(key);
    if (existing) {
      return existing;
    }

    const asked = new Promise<PromptResponse>((resolve, reject) => {
      const id = crypto.randomUUID();
      openPrompts.set(id, { resolve, reject });
      const base64Event = Buffer.from(
        JSON.stringify(req.params ?? {}, undefined, 2),
      ).toString('base64');
      const forwardToBunker =
        !bunkerAsk &&
        !identity.privkey &&
        !!identity.bunker?.clientSecretKey &&
        BUNKER_CALLS.has(req.method);
      const signer = signerQuery(identity);
      const url = bunkerAsk
        ? `prompt.html?method=${encodeURIComponent(req.method)}&host=${encodeURIComponent(req.host)}&id=${id}&nick=${encodeURIComponent(identity.nick)}&bunker=1&ask=${bunkerSiteQuestion(req.params)}${signer}`
        : `prompt.html?method=${encodeURIComponent(req.method)}&host=${encodeURIComponent(req.host)}&id=${id}&nick=${encodeURIComponent(identity.nick)}&event=${encodeURIComponent(base64Event)}${forwardToBunker ? '&bunker=1' : ''}${signer}`;
      pages
        .open({
          id,
          url,
          width: 375,
          height: 600,
          siteTabId,
          // Closing the tab without a choice fails this request once, like closing the window.
          onClosed: () => {
            const openPrompt = openPrompts.get(id);
            if (!openPrompt) {
              return;
            }
            openPrompts.delete(id);
            openPrompt.resolve('reject-once');
          },
        })
        .catch((error: unknown) => {
          openPrompts.delete(id);
          const detail = error instanceof Error ? error.message : 'unknown';
          backgroundCommon.debug(`Error creating window: ${detail}`, 'error');
          reject(error);
        });
    }).then(async (response) => {
      if (response === 'approve' || response === 'reject') {
        // An approved deletion or erase is never remembered; a refusal is.
        if (bunkerAsk && response === 'approve') {
          return response;
        }
        const rawKind = req.params?.kind;
        const kind = typeof rawKind === 'number' ? rawKind : undefined;
        await backgroundCommon.storePermission(
          browserSessionData,
          identity,
          req.host,
          req.method,
          response === 'approve' ? 'allow' : 'deny',
          kind,
        );
      }
      return response;
    });

    const settled = asked.finally(() => {
      if (pendingPermissions.get(key) === settled) {
        pendingPermissions.delete(key);
      }
    });
    pendingPermissions.set(key, settled);
    return settled;
  };

  const snapshotCard = (card: LiveCard): PermissionCardSnapshot => {
    card.revision += 1;
    return {
      revision: card.revision,
      lines: card.items.map((item) => describePermissionRequest(item.req)),
    };
  };

  const publishCard = (card: LiveCard): void => {
    if (!card.ready || card.closed) {
      return;
    }
    const payload = snapshotCard(card);
    try {
      const pending = browser.runtime.sendMessage({
        type: 'card-lines',
        id: card.id,
        ...payload,
      });
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // The prompt reads the list when it connects.
    }
  };

  const failCard = (card: LiveCard, error: unknown): void => {
    if (card.closed) {
      return;
    }
    card.closed = true;
    if (liveCards.get(card.key) === card) {
      liveCards.delete(card.key);
    }
    openCards.delete(card.id);
    const detail = error instanceof Error ? error.message : 'unknown';
    backgroundCommon.debug(`Error creating window: ${detail}`, 'error');
    const items = card.items.splice(0, card.items.length);
    for (const item of items) {
      item.reject(error);
    }
  };

  const cardWindowUrl = (card: LiveCard): string => {
    const host = encodeURIComponent(card.host);
    const nick = encodeURIComponent(card.nick);
    const bunker = card.bunker ? '&bunker=1' : '';
    return `prompt.html?card=1&host=${host}&id=${card.id}&nick=${nick}${bunker}${signerQuery(card.identity)}`;
  };

  const openCardWindow = (card: LiveCard): void => {
    pages
      .open({
        id: card.id,
        url: cardWindowUrl(card),
        width: 375,
        height: 600,
        siteTabId: card.siteTabId,
        // Closing the tab without a choice fails the shown requests once, like closing the window.
        onClosed: () => {
          if (openCards.get(card.id) === card) {
            void settleCard(card, 'reject-once');
          }
        },
      })
      .catch((error: unknown) => {
        failCard(card, error);
      });
  };

  const startCard = (
    key: string,
    session: BrowserSessionData,
    identity: Identity_DECRYPTED,
    host: string,
    bunker: boolean,
    items: CardItem[],
    siteTabId?: number,
  ): LiveCard => {
    const card: LiveCard = {
      id: crypto.randomUUID(),
      key,
      bunker,
      nick: identity.nick,
      host,
      session,
      identity,
      items: [...items],
      shown: 0,
      revision: 0,
      ready: false,
      closed: false,
      settling: false,
      siteTabId,
    };
    liveCards.set(key, card);
    openCards.set(card.id, card);
    openCardWindow(card);
    return card;
  };

  const rememberDecisions = async (
    session: BrowserSessionData,
    identity: Identity_DECRYPTED,
    items: CardItem[],
    response: 'approve' | 'reject',
  ): Promise<void> => {
    const seen = new Set<string>();
    for (const item of items) {
      const req = item.req;
      const kind =
        req.method === 'signEvent' && typeof req.params?.kind === 'number'
          ? req.params.kind
          : undefined;
      if (response === 'approve' && isUnrememberedSign(req.method, req.params)) {
        continue;
      }
      const stamp = `${req.method}\n${kind ?? ''}`;
      if (seen.has(stamp)) {
        continue;
      }
      seen.add(stamp);
      await backgroundCommon.storePermission(
        session,
        identity,
        req.host,
        req.method,
        response === 'approve' ? 'allow' : 'deny',
        kind,
      );
    }
  };

  const settleCard = async (
    card: LiveCard,
    response: PromptResponse,
  ): Promise<void> => {
    if (card.closed || card.settling) {
      return;
    }
    card.settling = true;
    const approving = response === 'approve' || response === 'approve-once';
    const count =
      card.shown > 0 ? card.shown : approving ? 0 : card.items.length;
    const decided = card.items.splice(0, count);
    const rest = card.items.splice(0, card.items.length);
    card.closed = true;
    if (liveCards.get(card.key) === card) {
      liveCards.delete(card.key);
    }
    openCards.delete(card.id);

    try {
      if (
        (response === 'approve' || response === 'reject') &&
        decided.length > 0
      ) {
        await rememberDecisions(card.session, card.identity, decided, response);
      }
      for (const item of decided) {
        item.resolve(response);
      }
    } catch (error) {
      for (const item of decided) {
        item.reject(error);
      }
    }

    if (rest.length > 0) {
      startCard(
        card.key,
        card.session,
        card.identity,
        card.host,
        card.bunker,
        rest,
        card.siteTabId,
      );
    }
  };

  const askCard = (
    session: BrowserSessionData,
    identity: Identity_DECRYPTED,
    req: BackgroundRequestMessage,
    siteTabId?: number,
  ): Promise<PromptResponse> => {
    const key = `card\n${req.host}`;
    const bunker =
      !identity.privkey &&
      !!identity.bunker?.clientSecretKey &&
      isConsequenceMethod(req.method);
    const current = liveCards.get(key);
    if (current && !current.closed && !current.settling) {
      return new Promise((resolve, reject) => {
        current.items.push({ req, resolve, reject });
        publishCard(current);
      });
    }
    return new Promise((resolve, reject) => {
      startCard(
        key,
        session,
        identity,
        req.host,
        bunker,
        [{ req, resolve, reject }],
        siteTabId,
      );
    });
  };

  browser.runtime.onMessage.addListener(async (message: any, sender: any) => {
    backgroundCommon.debug('Message received');
    const request = message as BackgroundRequestMessage | PromptResponseMessage;
    const nip07 = request as Partial<BackgroundRequestMessage>;
    if (typeof nip07.method === 'string' && typeof nip07.host === 'string') {
      backgroundCommon.debug(`${nip07.method} ${nip07.host}`);
    }

    const cardMessage = message as {
      type?: string;
      id?: string;
      count?: number;
    };
    if (cardMessage?.type === 'card-lines') {
      return;
    }
    if (cardMessage?.type === 'card-ready' && typeof cardMessage.id === 'string') {
      const card = openCards.get(cardMessage.id);
      if (!card || card.closed) {
        return { revision: 0, lines: [] };
      }
      card.ready = true;
      return snapshotCard(card);
    }
    if (cardMessage?.type === 'card-shown' && typeof cardMessage.id === 'string') {
      const card = openCards.get(cardMessage.id);
      const count = cardMessage.count;
      if (
        card &&
        !card.closed &&
        !card.settling &&
        typeof count === 'number' &&
        count > card.shown &&
        count <= card.items.length
      ) {
        card.shown = count;
      }
      return;
    }
    if (cardMessage?.type === 'bind-site') {
      const host = (message as { host?: unknown }).host;
      const identityId = (message as { identityId?: unknown }).identityId;
      if (!usableHost(host) || typeof identityId !== 'string' || identityId.length === 0) {
        return;
      }
      const current = await backgroundCommon.getBrowserSessionData();
      const identity = current?.[`identity_${identityId}`];
      if (!current || !identity) {
        return;
      }
      await enqueueSiteWrite(host, identity, true);
      return;
    }
    if (cardMessage?.type === 'connect-desktop') {
      void connectThisBrowser(backgroundCommon);
      return;
    }
    if (cardMessage?.type === 'connect-desktop-again') {
      // "Connect again" in the notice window: answers with the code Gooti Desktop shows.
      return connectAgain(backgroundCommon, (message as { fresh?: unknown }).fresh === true);
    }
    if (cardMessage?.type === 'check-desktop') {
      void checkThisBrowser(backgroundCommon);
      return;
    }
    if (cardMessage?.type === 'clear-site') {
      const host = (message as { host?: unknown }).host;
      if (!usableHost(host)) {
        return;
      }
      await enqueueSiteClear(host);
      return;
    }

    if ((request as PromptResponseMessage | IndexPromptResponseMessage)?.id) {
      // Handle prompt response
      const message = request as
        | PromptResponseMessage
        | IndexPromptResponseMessage;

      if (message.response === 'unlocked' || message.response === 'locked') {
        // Response from  index-prompt
        const indexPrompt = openIndexPrompts.get(message.id);
        if (!indexPrompt) {
          throw new Error(
            'Index prompt response could not be matched to any previous request.',
          );
        }

        openIndexPrompts.delete(message.id);
        pages.answered(message.id);
        if (message.response === 'locked') {
          backgroundCommon.debug(
            'Unlock window closed before this site had an identity.',
          );
          indexPrompt.reject(new Error(UNLOCK_DISMISSED));
        } else {
          indexPrompt.resolve(message.response);
        }
      } else {
        // Response from regular prompt
        const card = openCards.get(message.id);
        if (card) {
          await settleCard(card, message.response);
          pages.answered(message.id);
          return;
        }
        const openPrompt = openPrompts.get(message.id);
        if (!openPrompt) {
          throw new Error(
            'Prompt response could not be matched to any previous request.',
          );
        }

        openPrompt.resolve(message.response);
        openPrompts.delete(message.id);
        pages.answered(message.id);
      }

      return;
    }

    const req = request as BackgroundRequestMessage;
    // The site's tab, shown again when a prompt tab closes (Firefox for Android).
    const siteTabId: number | undefined =
      typeof sender?.tab?.id === 'number' ? sender.tab.id : undefined;
    if (!isNip07Method(req.method)) {
      throw new Error(`Not supported request method '${String(req.method)}'.`);
    }
    if (!usableHost(req.host)) {
      throw new Error('Permission denied');
    }

    let identityNick: string | undefined;
    let once = false;
    const kind =
      req.method === 'signEvent' && typeof req.params?.kind === 'number'
        ? req.params.kind
        : undefined;
    const note = (
      outcome: 'allowed' | 'once' | 'denied' | 'dismissed' | 'failed',
      reason?: string,
    ) =>
      noteActivity(backgroundCommon.debug.bind(backgroundCommon), {
        host: req.host,
        ...(identityNick ? { identity: identityNick } : {}),
        method: req.method,
        ...(kind !== undefined ? { kind } : {}),
        outcome,
        ...(reason ? { reason } : {}),
      });

    try {
    let browserSessionData = await backgroundCommon.getBrowserSessionData();
    if (pendingUnlock || !browserSessionData) {
      await waitForUnlock(req.host, siteTabId);
      browserSessionData = await backgroundCommon.getBrowserSessionData();
    }
    if (!browserSessionData) {
      throw new Error('Gooti is locked.');
    }

    let currentIdentity = identityForSite(browserSessionData, req.host);
    if (pendingUnlock || !currentIdentity) {
      await waitForUnlock(req.host, siteTabId);
      browserSessionData = await backgroundCommon.getBrowserSessionData();
      currentIdentity = browserSessionData
        ? identityForSite(browserSessionData, req.host)
        : undefined;
    }
    if (!browserSessionData) {
      throw new Error('Gooti is locked.');
    }
    if (!currentIdentity) {
      throw new Error(UNLOCK_DISMISSED);
    }
    identityNick = currentIdentity.nick;
    // Gooti Desktop allowed this browser's own key: sign with it (in memory, never stored).
    currentIdentity = withBrowserKey(browserSessionData, currentIdentity);
    if (
      !currentIdentity.privkey &&
      BUNKER_CALLS.has(req.method) &&
      !currentIdentity.bunker?.clientSecretKey
    ) {
      throw new Error(
        heldByGootiDesktop(browserSessionData, currentIdentity) ? DESKTOP_NOT_ALLOWED : BUNKER_NOT_CONNECTED,
      );
    }

    if (bunkerDecides(currentIdentity, req.method)) {
      if (
        isUnrememberedSign(req.method, req.params) &&
        !heldByGootiDesktop(browserSessionData, currentIdentity)
      ) {
        const permissionState = backgroundCommon.checkPermissions(
          browserSessionData,
          currentIdentity,
          req.host,
          req.method,
          req.params,
        );
        if (permissionState === false) {
          throw new Error('Permission denied');
        }
        const response = await askPermission(
          browserSessionData,
          currentIdentity,
          req,
          true,
          siteTabId,
        );
        if (['reject', 'reject-once'].includes(response)) {
          throw new Error('Permission denied');
        }
      }
    } else {
      const permissionState = backgroundCommon.checkPermissions(
        browserSessionData,
        currentIdentity,
        req.host,
        req.method,
        req.params,
      );

      if (permissionState === false) {
        throw new Error('Permission denied');
      }

      if (permissionState === undefined) {
        const response = isConsequenceMethod(req.method)
            ? await askCard(browserSessionData, currentIdentity, req, siteTabId)
            : await askPermission(browserSessionData, currentIdentity, req, false, siteTabId);

        if (['reject', 'reject-once'].includes(response)) {
          throw new Error('Permission denied');
        }
        if (response === 'approve-once') {
          once = true;
        }
      } else {
        backgroundCommon.debug('Request allowed (via saved permission).');
      }
    }

    const callOptions = bunkerCallOptions(browserSessionData, currentIdentity, req.host);
    let result: unknown;
    switch (req.method) {
      case 'getPublicKey':
        result = publicKeyOf(currentIdentity);
        break;

      case 'signEvent':
        result = currentIdentity.privkey
          ? backgroundCommon.signEvent(req.params, currentIdentity.privkey)
          : await forwarder.signEvent(
              connectedBunker(currentIdentity).clientSecretKey,
              connectedBunker(currentIdentity).bunker,
              req.params,
              callOptions,
            );
        break;

      case 'nip04.encrypt':
        result = currentIdentity.privkey
          ? await backgroundCommon.nip04Encrypt(
              currentIdentity.privkey,
              req.params.peerPubkey,
              req.params.plaintext,
            )
          : await forwarder.nip04Encrypt(
              connectedBunker(currentIdentity).clientSecretKey,
              connectedBunker(currentIdentity).bunker,
              req.params.peerPubkey,
              req.params.plaintext,
              callOptions,
            );
        break;

      case 'nip44.encrypt':
        result = currentIdentity.privkey
          ? await backgroundCommon.nip44Encrypt(
              currentIdentity.privkey,
              req.params.peerPubkey,
              req.params.plaintext,
            )
          : await forwarder.nip44Encrypt(
              connectedBunker(currentIdentity).clientSecretKey,
              connectedBunker(currentIdentity).bunker,
              req.params.peerPubkey,
              req.params.plaintext,
              callOptions,
            );
        break;

      case 'nip04.decrypt':
        result = currentIdentity.privkey
          ? await backgroundCommon.nip04Decrypt(
              currentIdentity.privkey,
              req.params.peerPubkey,
              req.params.ciphertext,
            )
          : await forwarder.nip04Decrypt(
              connectedBunker(currentIdentity).clientSecretKey,
              connectedBunker(currentIdentity).bunker,
              req.params.peerPubkey,
              req.params.ciphertext,
              callOptions,
            );
        break;

      case 'nip44.decrypt':
        result = currentIdentity.privkey
          ? await backgroundCommon.nip44Decrypt(
              currentIdentity.privkey,
              req.params.peerPubkey,
              req.params.ciphertext,
            )
          : await forwarder.nip44Decrypt(
              connectedBunker(currentIdentity).clientSecretKey,
              connectedBunker(currentIdentity).bunker,
              req.params.peerPubkey,
              req.params.ciphertext,
              callOptions,
            );
        break;

      default:
        throw new Error(`Not supported request method '${req.method}'.`);
    }

    if (usableHost(req.host)) {
      try {
        await enqueueSiteWrite(req.host, currentIdentity, false);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : 'unknown';
        backgroundCommon.debug(`Site binding was not stored: ${detail}`, 'error');
      }
    }
    await note(once ? 'once' : 'allowed');
    return result;
    } catch (caught) {
      let error = caught;
      if (error instanceof Error && error.message === DESKTOP_DISCONNECTED) {
        // Disconnected on the desktop: forget the allowance. A new key asks again next time.
        void forgetDesktopAllowance(backgroundCommon);
      }
      if (error instanceof Error && error.message === DESKTOP_RETIRED_KEY) {
        // The shared key from an older backup: this browser needs its own key allowed.
        error = new Error(DESKTOP_NOT_ALLOWED);
      }
      const silent = bunkerSilence(error);
      await note(activityOutcome(error), silent ? (error as Error).message : undefined);
      if (silent) {
        showSilenceNotice(pages, silent, req.host, identityNick);
      }
      throw error;
    }
  });
};
