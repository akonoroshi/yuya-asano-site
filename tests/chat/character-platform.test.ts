import assert from "node:assert/strict";
import { test } from "node:test";
import { beginMobileCharacterSession, isAppleMobile } from "../../src/lib/chat/character-platform.ts";

const desktopSafari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.6 Safari/605.1.15";

test("iPhone and iPad select the low-memory 3D renderer", () => {
  assert.equal(isAppleMobile({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Version/18.6 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
  }), true);
  assert.equal(isAppleMobile({
    userAgent: desktopSafari,
    platform: "iPhone",
    maxTouchPoints: 5,
  }), true);
  assert.equal(isAppleMobile({
    userAgent: desktopSafari,
    platform: "MacIntel",
    maxTouchPoints: 5,
  }), true);
});

test("desktop Safari and other touch platforms keep the standard renderer path", () => {
  assert.equal(isAppleMobile({ userAgent: desktopSafari, platform: "MacIntel", maxTouchPoints: 0 }), false);
  assert.equal(isAppleMobile({
    userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/134.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    maxTouchPoints: 5,
  }), false);
});

function tabStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test("an interrupted WebKit render falls back after an automatic reload", () => {
  const storage = tabStorage();
  const firstPage = new EventTarget();
  assert.equal(typeof beginMobileCharacterSession(() => storage, firstPage), "function");
  assert.equal(beginMobileCharacterSession(() => storage, new EventTarget()), undefined);
  firstPage.dispatchEvent(new Event("pagehide"));
  assert.equal(typeof beginMobileCharacterSession(() => storage, new EventTarget()), "function");
});

test("an explicit WebGL failure keeps the fallback for this tab", () => {
  const storage = tabStorage();
  const page = new EventTarget();
  const fail = beginMobileCharacterSession(() => storage, page);
  assert.ok(fail);
  fail();
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(beginMobileCharacterSession(() => storage, new EventTarget()), undefined);
});
