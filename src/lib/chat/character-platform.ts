type CharacterPlatform = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">;

/** Keep the memory-intensive 3D stage off iOS, including desktop-mode WebKit. */
export function useCharacterPortrait({ userAgent, platform, maxTouchPoints }: CharacterPlatform): boolean {
  return /iPhone|iPad|iPod/i.test(userAgent)
    || /^(iPhone|iPad|iPod)$/i.test(platform)
    || (platform === "MacIntel" && maxTouchPoints > 1);
}
