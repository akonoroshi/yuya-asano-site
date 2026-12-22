import assert from "node:assert/strict";
import { test } from "node:test";
import { useCharacterPortrait } from "../../src/lib/chat/character-platform.ts";

const desktopSafari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.6 Safari/605.1.15";

test("iPhone and iPad select the portrait before the 3D renderer is imported", () => {
  assert.equal(useCharacterPortrait({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Version/18.6 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
  }), true);
  assert.equal(useCharacterPortrait({
    userAgent: desktopSafari,
    platform: "iPhone",
    maxTouchPoints: 5,
  }), true);
  assert.equal(useCharacterPortrait({
    userAgent: desktopSafari,
    platform: "MacIntel",
    maxTouchPoints: 5,
  }), true);
});

test("desktop Safari and other touch platforms keep the standard renderer path", () => {
  assert.equal(useCharacterPortrait({ userAgent: desktopSafari, platform: "MacIntel", maxTouchPoints: 0 }), false);
  assert.equal(useCharacterPortrait({
    userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/134.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    maxTouchPoints: 5,
  }), false);
});
