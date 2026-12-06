/**
 * Sends the report over SMTP (SMTP_URL, e.g. smtps://user:pass@smtp.example.com).
 * The transport can be swapped, which is how the tests check the message
 * without sending anything.
 */
import nodemailer, { type Transporter } from 'nodemailer';

export interface Email {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
}

export function smtpTransport(url = process.env.SMTP_URL): Transporter {
  if (!url) throw new Error('Set SMTP_URL (e.g. smtps://user:pass@smtp.example.com:465) to email the report.');
  return nodemailer.createTransport(url);
}

export async function sendReport(email: Email, transport: Transporter = smtpTransport()): Promise<string> {
  if (!email.to.length) throw new Error('No recipients: pass --email someone@example.com.');
  const info = await transport.sendMail({ from: email.from, to: email.to, subject: email.subject, html: email.html, text: email.text });
  return info.messageId;
}
