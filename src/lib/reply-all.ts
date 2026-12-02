// Who a "Reply all" goes to. Missive's in-page API can open a reply to the
// open email but has no reply-all, so the page lists the recipients itself
// and hands them to Missive.reply's mailto: the sender (or its Reply-To),
// everyone else on To, and Cc as it was, minus our own addresses.

/** An address as Missive gives it (from_field, to_fields, ...). */
export type EmailAddressField = { address?: string | null; name?: string | null };

export type ReplyAllFields = {
  to_fields: { address: string; name?: string }[];
  cc_fields: { address: string; name?: string }[];
};

/**
 * Our own email domains, left out of a reply-all so we don't write to
 * ourselves. Set NEXT_PUBLIC_OWN_EMAIL_DOMAINS (comma-separated) to change
 * them; read when the app is built.
 */
export function ownEmailDomains(): string[] {
  return (process.env.NEXT_PUBLIC_OWN_EMAIL_DOMAINS || "skylinecourierlogistics.com")
    .split(",")
    .map((domain) => domain.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/** True for an address at one of our domains (or a subdomain of one). */
export function isOwnAddress(address: string | null | undefined, domains: string[] = ownEmailDomains()): boolean {
  const domain = (address ?? "").trim().toLowerCase().split("@")[1] ?? "";
  return Boolean(domain) && domains.some((own) => domain === own || domain.endsWith(`.${own}`));
}

/**
 * The To and Cc of a reply-all to `message`; null when nobody is left once
 * our own addresses are taken out.
 */
export function replyAllFields(
  message: {
    from_field?: EmailAddressField | null;
    reply_to_fields?: EmailAddressField[] | null;
    to_fields?: EmailAddressField[] | null;
    cc_fields?: EmailAddressField[] | null;
  },
  domains: string[] = ownEmailDomains(),
): ReplyAllFields | null {
  const seen = new Set<string>();
  const take = (fields: (EmailAddressField | null | undefined)[]) => {
    const out: { address: string; name?: string }[] = [];
    for (const field of fields) {
      const address = field?.address?.trim();
      if (!address || !address.includes("@") || isOwnAddress(address, domains)) continue;
      const key = address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const name = field?.name?.trim();
      out.push(name ? { address, name } : { address });
    }
    return out;
  };

  const replyTo = message.reply_to_fields?.length ? message.reply_to_fields : [message.from_field];
  const to = take([...replyTo, ...(message.to_fields ?? [])]);
  const cc = take(message.cc_fields ?? []);
  if (!to.length && !cc.length) return null;
  // Only Cc'd people left (we sent the email to ourselves): they become the To.
  return to.length ? { to_fields: to, cc_fields: cc } : { to_fields: cc, cc_fields: [] };
}
