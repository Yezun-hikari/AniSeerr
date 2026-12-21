import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsSchema, type Settings } from '../core/settings.ts';
import { silentLog } from '../../test/fixtures/arr/fakes.ts';
import { EmailNotifier, type Mail } from './email.ts';

const configured = { notifyEmailEnabled: true, smtpHost: 'smtp.example.org', notifyEmailTo: 'me@example.org' };

function setup(over: Partial<Settings> = configured, fail?: Error) {
  const s = settingsSchema.parse(over);
  const sent: Mail[] = [];
  const log = { ...silentLog, warn: vi.fn(), info: vi.fn() };
  const sendMail = vi.fn(async (_s: Settings, mail: Mail) => {
    if (fail) throw fail;
    sent.push(mail);
  });
  const n = new EmailNotifier({ settings: { get: () => s }, log, delayMs: 1000, sendMail });
  return { n, sent, log, sendMail };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('EmailNotifier', () => {
  it('does nothing when disabled or incomplete', async () => {
    for (const over of [{}, { ...configured, notifyEmailEnabled: false }, { ...configured, smtpHost: '' }, { ...configured, notifyEmailTo: '' }]) {
      const { n, sendMail } = setup(over);
      n.notify('x');
      await n.flush();
      expect(sendMail).not.toHaveBeenCalled();
    }
  });

  it('batches lines into one mail after the delay', async () => {
    vi.useFakeTimers();
    const { n, sent } = setup();
    n.notify('Fehlgeschlagen: A – x');
    n.notify('Nicht gefunden: B – y');
    await vi.advanceTimersByTimeAsync(999);
    expect(sent).toHaveLength(0);
    n.notify('Nicht gefunden: C – z');
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('AniSeerr: 3 Download(s) brauchen Aufmerksamkeit');
    expect(sent[0]!.text).toContain('- Fehlgeschlagen: A – x\n- Nicht gefunden: B – y\n- Nicht gefunden: C – z');
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(1);
  });

  it('flush never throws and logs a warning', async () => {
    const { n, log } = setup(configured, new Error('ECONNREFUSED'));
    n.notify('x');
    await expect(n.flush()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('E-Mail-Benachrichtigung fehlgeschlagen', expect.any(Error));
  });

  it('sendTest', async () => {
    expect(await setup({ ...configured, smtpHost: '' }).n.sendTest()).toEqual({ ok: false, message: 'SMTP-Server fehlt' });
    expect(await setup({ ...configured, notifyEmailTo: '' }).n.sendTest()).toEqual({ ok: false, message: 'Empfänger fehlt' });
    const ok = setup({ ...configured, notifyEmailEnabled: false });
    expect(await ok.n.sendTest()).toEqual({ ok: true, message: 'Testmail an me@example.org gesendet' });
    expect(ok.sent[0]!.subject).toBe('AniSeerr: Testmail');
    expect(await setup(configured, new Error('auth failed')).n.sendTest()).toEqual({ ok: false, message: 'Senden fehlgeschlagen: auth failed' });
  });
});
