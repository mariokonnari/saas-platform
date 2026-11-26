import { afterEach } from "vitest";
import { createFakeApi, json, randomPassword, type FakeApi, type Handler } from "./fake-api.js";

// Helpers for the organization screens of orgs-and-invites stop 6a.

/** A fake API with the account signed in. */
export function signedInApi(): FakeApi {
  const api = createFakeApi();
  api.account.password = randomPassword();
  api.signedIn = true;
  return api;
}

/** An answer the test releases by hand, so it can act while a request is in flight. */
export interface Held {
  handler: Handler;
  /** How many requests are waiting. */
  readonly waiting: number;
  /** Answers every waiting request with what `answer` returns at that moment. */
  release(answer: () => Response): void;
}

export function held(): Held {
  const waiting: ((response: Response) => void)[] = [];
  return {
    handler: () => new Promise<Response>((resolve) => waiting.push(resolve)),
    get waiting() {
      return waiting.length;
    },
    release(answer) {
      for (const resolve of waiting.splice(0)) resolve(answer());
    },
  };
}

export const notFound = () =>
  json(404, { error: { code: "not_found", message: "fixed message" }, requestId: "r" });

/** Every test file of the organization screens starts with empty browser storage. */
export function clearStorageAfterEach(): void {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
}
