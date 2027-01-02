import type { RemoteAccess } from "./access.ts";
import type { ShowDialog } from "./dialog.ts";
import type { Texts } from "./i18n.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** hilo decides when to alert, but could be made to pester the user. */
const ALERTS_PER_DAY = 3;
const TITLE = "Hilos y Latas";
/** In hilo's folder. */
const CERTIFICATES = "npm run certificates";
const RESUME = "npm run access -- resume";
/** In lata's. */
const PAUSE = "npm run remote -- pause";
const STOP = "npm run outbox -- stop";

export type AlertOutcome = "shown" | "already open" | "refused" | "failed";

/**
 * Tells the user that hilo found a certificate that the Mac didn't request, and
 * lets them pause remote access.
 */
export class CertificateAlert {
  readonly #access: RemoteAccess;
  readonly #cancelRemote: () => number;
  readonly #show: ShowDialog | null;
  readonly #texts: Texts;
  readonly #log: (text: string) => void;
  readonly #now: () => number;
  /** Also here, because saving them can fail. */
  #alerts: number[] = [];
  /** Whether the dialog opened, until the user answers it. */
  #opened: Promise<boolean> | null = null;
  /** Whether the user answered the last one. That can be before this knows that it opened. */
  #isAnswered = false;

  constructor(options: {
    access: RemoteAccess;
    cancelRemote: () => number;
    /** Null if nothing may be shown. */
    show: ShowDialog | null;
    texts: Texts;
    log: (text: string) => void;
    now?: () => number;
  }) {
    this.#access = options.access;
    this.#cancelRemote = options.cancelRemote;
    this.#show = options.show;
    this.#texts = options.texts;
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
  }

  /** Returns once the dialog is open, without waiting for the user. */
  async alert(): Promise<AlertOutcome> {
    const show = this.#show;
    if (!show) return "failed";
    // There is nothing to pause.
    if (!this.#access.isOn()) return "refused";
    if (this.#opened) return (await this.#opened) ? "already open" : "failed";
    const now = this.#now();
    this.#alerts = this.#alerts.filter((time) => Math.abs(now - time) < DAY_MS);
    const alerts = new Set([...this.#alerts, ...this.#access.alerts(now)]);
    if (alerts.size >= ALERTS_PER_DAY) return "refused";

    return (await this.#openAndCount(show, now)) ? "shown" : "failed";
  }

  async #openAndCount(show: ShowDialog, now: number): Promise<boolean> {
    if (!(await this.#open(show))) return false;
    this.#alerts.push(now);
    try {
      this.#access.recordAlert(now, { isAnswered: this.#isAnswered });
    } catch {
      this.#log("could not save when the user was alerted");
    }
    return true;
  }

  /**
   * Shows the last alert again if lata stopped before the user answered it, which
   * closed it. hilo won't repeat it for a day. It counts as another, because
   * someone who broke into hilo's front end could make it restart.
   */
  async reopen(): Promise<void> {
    const show = this.#show;
    const now = this.#now();
    try {
      if (!show || this.#opened || !this.#access.isOn()) return;
      if (!this.#access.isUnanswered(now)) return;
      if (this.#access.alerts(now).length >= ALERTS_PER_DAY) return;
    } catch {
      return;
    }
    await this.#openAndCount(show, now);
  }

  /** Returns whether it opened. */
  #open(show: ShowDialog): Promise<boolean> {
    const { t } = this.#texts;
    const pause = t("certificate-alert.pause");
    const { opened, answer } = show({
      title: TITLE,
      message: t("certificate-alert.message", { command: CERTIFICATES }),
      buttons: [pause, t("certificate-alert.notNow")],
    });
    this.#opened = opened;
    this.#isAnswered = false;
    const finish = (button: string | null) => {
      this.#opened = null;
      if (button === pause) this.#pause(show);
      // It closed by itself, so the user may not have seen it.
      if (button === null) return;
      this.#isAnswered = true;
      try {
        this.#access.recordAnswer();
      } catch {
        this.#log("could not save that the user answered the alert");
      }
    };
    // Nothing waits for this, so an error here would stop lata.
    answer
      .then(finish)
      .catch(() => this.#log("could not act on the answer to the alert"));
    return opened;
  }

  #pause(show: ShowDialog): void {
    const { t } = this.#texts;
    const close = t("certificate-alert.close");
    const tell = async (message: string) => {
      const { opened } = show({ title: TITLE, message, buttons: [close] });
      if (!(await opened)) this.#log("could not show what pausing did");
    };
    const failed = () => this.#log("could not show what pausing did");
    let cancelled: number | null;
    try {
      cancelled = this.#access.pause(this.#cancelRemote);
    } catch {
      this.#log("could not pause remote access");
      tell(t("certificate-alert.failed", { command: PAUSE })).catch(failed);
      return;
    }
    const problem =
      cancelled === null
        ? t("certificate-alert.notCancelled", { command: STOP })
        : null;
    this.#log(
      `the user paused remote access; ${problem ? "could not cancel texts" : `${cancelled} texts were cancelled`}`,
    );
    const paused = t("certificate-alert.paused", {
      certificates: CERTIFICATES,
      resume: RESUME,
    });
    tell(problem ? `${problem}\n\n${paused}` : paused).catch(failed);
  }
}
