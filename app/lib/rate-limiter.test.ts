import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loginRateLimiter, passwordCheckRateLimiter } from "./rate-limiter";

const MINUTE = 60_000;
const START = new Date("2026-03-02T09:00:00Z");
let key: string;
let n = 0;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  key = `login:203.0.113.${++n}:user@staff.example`;
});
afterEach(() => vi.useRealTimers());

const fail = (times: number) => {
  for (let i = 0; i < times; i++) loginRateLimiter.recordAttempt(key);
};
const minutesLater = (minutes: number) => vi.setSystemTime(START.getTime() + minutes * MINUTE);

describe("login rate limiter", () => {
  it("counts down from five and blocks on the fifth failure", () => {
    expect(loginRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 5 });
    fail(4);
    expect(loginRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 1 });
    fail(1);
    expect(loginRateLimiter.isBlocked(key)).toEqual({
      blocked: true,
      remainingAttempts: 0,
      retryAfter: new Date("2026-03-02T09:30:00Z"),
    });
  });

  it("does not block a different person or address", () => {
    fail(5);
    expect(loginRateLimiter.isBlocked(`${key}x`).blocked).toBe(false);
  });

  it("lifts the block after exactly 30 minutes, with a full set of attempts", () => {
    fail(5);
    vi.setSystemTime(START.getTime() + 30 * MINUTE - 1);
    expect(loginRateLimiter.isBlocked(key).blocked).toBe(true);
    minutesLater(30);
    expect(loginRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 5 });
    fail(1);
    expect(loginRateLimiter.isBlocked(key).remainingAttempts).toBe(4);
  });

  it("measures the block from the last failure, not the first", () => {
    fail(4);
    minutesLater(10);
    fail(1);
    minutesLater(31);
    expect(loginRateLimiter.isBlocked(key).blocked).toBe(true);
    minutesLater(40);
    expect(loginRateLimiter.isBlocked(key).blocked).toBe(false);
  });

  it("forgets old failures once 15 minutes have passed", () => {
    fail(4);
    minutesLater(15);
    expect(loginRateLimiter.isBlocked(key).remainingAttempts).toBe(1);
    vi.setSystemTime(START.getTime() + 15 * MINUTE + 1);
    expect(loginRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 5 });
    fail(1);
    expect(loginRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 4 });
  });

  it("a successful login clears the count", () => {
    fail(5);
    loginRateLimiter.reset(key);
    expect(loginRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 5 });
  });

  it("the hourly cleanup never lifts a block that is still running", () => {
    fail(5);
    minutesLater(29);
    loginRateLimiter.cleanup();
    expect(loginRateLimiter.isBlocked(key).blocked).toBe(true);
  });

  it("the password checker allows 30 checks, then waits 10 minutes", () => {
    for (let i = 0; i < 30; i++) passwordCheckRateLimiter.recordAttempt(key);
    expect(passwordCheckRateLimiter.isBlocked(key).blocked).toBe(true);
    minutesLater(10);
    expect(passwordCheckRateLimiter.isBlocked(key)).toEqual({ blocked: false, remainingAttempts: 30 });
  });
});
