// The real Resend client, wired so every mail carries an Idempotency-Key header.
//
// resend@2.0.0 has no idempotency option: emails.send(payload, options) hands `options` to
// fetch as is, and an `options.headers` replaces the client's own headers (including
// Authorization). So the client's default headers are copied and the key added to them.
import { Resend } from 'npm:resend@2.0.0';
import type { OutgoingMail, SendResult } from './handler.ts';

export function makeResendSend(apiKey: string): (mail: OutgoingMail, idempotencyKey: string) => Promise<SendResult> {
  const resend = new Resend(apiKey);
  // deno-lint-ignore no-explicit-any
  const defaults: Headers = (resend as any).headers;
  return (mail, idempotencyKey) => {
    const headers = new Headers(defaults);
    headers.set('Idempotency-Key', idempotencyKey);
    // deno-lint-ignore no-explicit-any
    return resend.emails.send(mail, { headers } as any) as Promise<SendResult>;
  };
}
