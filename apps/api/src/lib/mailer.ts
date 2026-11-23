import nodemailer from 'nodemailer';
import type { FastifyBaseLogger } from 'fastify';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Dev/test mailer: logs the message (including links) and keeps it in memory for tests. */
export class MemoryMailer implements Mailer {
  readonly sent: Mail[] = [];
  constructor(public log?: FastifyBaseLogger) {}
  async send(mail: Mail) {
    this.sent.push(mail);
    this.log?.info({ to: mail.to, subject: mail.subject }, `[dev mailer]\n${mail.text}`);
  }
  last(to?: string): Mail | undefined {
    return [...this.sent].reverse().find((m) => !to || m.to === to);
  }
}

export class SmtpMailer implements Mailer {
  private readonly transport;
  constructor(url: string, private readonly from: string) {
    this.transport = nodemailer.createTransport(url);
  }
  async send(mail: Mail) {
    await this.transport.sendMail({ from: this.from, ...mail });
  }
}
