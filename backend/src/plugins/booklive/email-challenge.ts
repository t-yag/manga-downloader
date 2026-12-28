import { randomUUID } from "node:crypto";

export const BOOKLIVE_CODE_TIMEOUT_MS = 10 * 60 * 1000;

/** Holds one browser login open while the user reads the email. */
export class BookLiveEmailChallenge {
  readonly id = randomUUID();
  private resolveRequest!: () => void;
  readonly requested = new Promise<void>((resolve) => { this.resolveRequest = resolve; });
  private sendCode?: (code: string | null) => void;

  requestCode = async (): Promise<string | null> => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<string | null>((resolve) => {
        this.sendCode = resolve;
        timeout = setTimeout(() => this.respond(null), BOOKLIVE_CODE_TIMEOUT_MS);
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
