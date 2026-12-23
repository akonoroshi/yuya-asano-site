type CharacterPlatform = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">;

/** Select the smaller 3D renderer on iOS, including desktop-mode WebKit. */
export function isAppleMobile({ userAgent, platform, maxTouchPoints }: CharacterPlatform): boolean {
  return /iPhone|iPad|iPod/i.test(userAgent)
    || /^(iPhone|iPad|iPod)$/i.test(platform)
    || (platform === "MacIntel" && maxTouchPoints > 1);
}

type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type MobileCharacterSession = {
  failed: () => void;
  finish: () => void;
};

/** A WebKit process termination can reload the page without dispatching pagehide. */
export function beginMobileCharacterSession(
  getStorage: () => TabStorage,
  lifecycle: EventTarget,
  { revision, retry = false }: { revision: string; retry?: boolean },
): MobileCharacterSession | undefined {
  // A failed older renderer must not lock out newer certified assets in the same tab.
  const key = "shino-mobile-renderer-active-v2:" + revision;
  let token: string;
  let storage: TabStorage;
  try {
    storage = getStorage();
    token = crypto.randomUUID();
    if (!retry && storage.getItem(key)) return undefined;
    storage.setItem(key, token);
  } catch {
    // In a tab that blocks storage, only an explicit tap may start WebGL.
    // An automatic reload will still be unable to start it.
    return retry ? { failed() {}, finish() {} } : undefined;
  }

  let failed = false;
  const release = () => {
    try {
      if (!failed && storage.getItem(key) === token) storage.removeItem(key);
    } catch {
      // Storage may become unavailable during navigation.
    }
  };
  const resume = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted) return;
    try {
      if (!storage.getItem(key)) storage.setItem(key, token);
    } catch {
      // A later automatic load will show the portrait if storage is unavailable.
    }
  };
  lifecycle.addEventListener("pagehide", release);
  lifecycle.addEventListener("pageshow", resume);
  return {
    failed() { failed = true; },
    finish() {
      release();
      lifecycle.removeEventListener("pagehide", release);
      lifecycle.removeEventListener("pageshow", resume);
    },
  };
}
