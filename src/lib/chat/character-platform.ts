type CharacterPlatform = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">;

/** Select the smaller 3D renderer on iOS, including desktop-mode WebKit. */
export function isAppleMobile({ userAgent, platform, maxTouchPoints }: CharacterPlatform): boolean {
  return /iPhone|iPad|iPod/i.test(userAgent)
    || /^(iPhone|iPad|iPod)$/i.test(platform)
    || (platform === "MacIntel" && maxTouchPoints > 1);
}

const mobileRendererKey = "shino-mobile-renderer-active-v1";

/** A WebKit process termination can reload the page without dispatching pagehide. */
type TabStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function beginMobileCharacterSession(getStorage: () => TabStorage, lifecycle: EventTarget) {
  let storage: TabStorage;
  let token: string;
  try {
    storage = getStorage();
    token = crypto.randomUUID();
    if (storage.getItem(mobileRendererKey)) return undefined;
    storage.setItem(mobileRendererKey, token);
  } catch {
    return undefined;
  }
  let failed = false;
  lifecycle.addEventListener("pagehide", () => {
    if (!failed && storage.getItem(mobileRendererKey) === token) storage.removeItem(mobileRendererKey);
  });
  lifecycle.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted && !storage.getItem(mobileRendererKey)) storage.setItem(mobileRendererKey, token);
  });
  return () => { failed = true; };
}
