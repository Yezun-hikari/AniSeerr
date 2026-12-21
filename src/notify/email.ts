/**
 * E-mail notifications (issue #14): jobs that failed finally or were not found are collected
 * for `delayMs` and sent as one mail, so a whole failing season gives one mail, not 24.
 */
import { createTransport } from 'nodemailer';
import type { Logger } from '../core/logger.ts';
import type { Settings } from '../core/settings.ts';
import type { ConnectionTest } from '../domain/contracts.ts';
import type { SettingsLike } from '../jobs/engine.ts';

export interface Mail {
  subject: string;
  text: string;
}

export interface EmailNotifierDeps {
  settings: SettingsLike;
  log: Logger;
  /** Batching window. Default 60 s. */
  delayMs?: number;
  /** Defaults to SMTP via nodemailer. */
  sendMail?: (s: Settings, mail: Mail) => Promise<void>;
}

// Transport per send, so setting changes apply without restart.
async function smtpSend(s: Settings, mail: Mail): Promise<void> {
  const transport = createTransport({
    host: s.smtpHost,
    port: s.smtpPort,
    secure: s.smtpSecure,
    auth: s.smtpUser ? { user: s.smtpUser, pass: s.smtpPassword } : undefined,
    // nodemailer defaults (2 min connect, 10 min idle) would hang the settings test button.
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  await transport.sendMail({ from: s.smtpFrom || s.smtpUser, to: s.notifyEmailTo, subject: mail.subject, text: mail.text });
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class EmailNotifier {
  private readonly settings: SettingsLike;
  private readonly log: Logger;
  private readonly delayMs: number;
  private readonly sendMail: (s: Settings, mail: Mail) => Promise<void>;
  private pending: string[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: EmailNotifierDeps) {
    this.settings = deps.settings;
    this.log = deps.log;
    this.delayMs = deps.delayMs ?? 60_000;
    this.sendMail = deps.sendMail ?? smtpSend;
  }

  notify(line: string): void {
    const s = this.settings.get();
    if (!s.notifyEmailEnabled || !s.smtpHost || !s.notifyEmailTo) return;
    this.pending.push(line);
    if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.delayMs);
      this.timer.unref();
    }
  }

  /** Sends what is pending now. Never throws. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const lines = this.pending;
    this.pending = [];
    if (!lines.length) return;
    try {
      await this.sendMail(this.settings.get(), {
        subject: `AniSeerr: ${lines.length} Download(s) brauchen Aufmerksamkeit`,
        text: `Folgende Downloads brauchen Aufmerksamkeit:\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`,
      });
      this.log.info(`E-Mail-Benachrichtigung gesendet (${lines.length})`);
    } catch (err) {
      this.log.warn('E-Mail-Benachrichtigung fehlgeschlagen', err);
    }
  }

  /** Works even when notifications are disabled. */
  async sendTest(): Promise<ConnectionTest> {
    const s = this.settings.get();
    if (!s.smtpHost) return { ok: false, message: 'SMTP-Server fehlt' };
    if (!s.notifyEmailTo) return { ok: false, message: 'Empfänger fehlt' };
    try {
      await this.sendMail(s, { subject: 'AniSeerr: Testmail', text: 'Diese Testmail bestätigt, dass die E-Mail-Benachrichtigungen von AniSeerr funktionieren.\n' });
      return { ok: true, message: `Testmail an ${s.notifyEmailTo} gesendet` };
    } catch (err) {
      return { ok: false, message: `Senden fehlgeschlagen: ${errMsg(err)}` };
    }
  }
}
