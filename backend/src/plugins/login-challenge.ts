import { randomUUID } from "node:crypto";

export const LOGIN_CODE_TIMEOUT_MS = 10 * 60 * 1000;

/** Holds one browser login open while the user enters a verification code. */
export class LoginChallenge {
  readonly id = randomUUID();
  private resolveRequest!: () => void;
  readonly requested = new Promise<void>((resolve) => { this.resolveRequest = resolve; });
  private sendCode?: (code: string | null) => void;

  requestCode = async (): Promise<string | null> => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<string | null>((resolve) => {
        this.sendCode = resolve;
        timeout = setTimeout(() => this.respond(null), LOGIN_CODE_TIMEOUT_MS);
        timeout.unref();
        this.resolveRequest();
      });
    } finally {
      clearTimeout(timeout);
    }
  };

  respond(code: string | null): boolean {
    const send = this.sendCode;
    if (!send) return false;
    this.sendCode = undefined;
    send(code);
    return true;
  }
}
