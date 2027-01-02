import { imapProvider } from "./imap";
import type { MailProvider, MailProviderRegistry } from "./provider";

// IMAP is the only mail source: Gmail, Outlook, iCloud, Yahoo, Fastmail or any IMAP server.
const registry = new Map<string, MailProvider>([[imapProvider.id, imapProvider]]);

export const mailProviders: MailProviderRegistry = {
  list() {
    return [...registry.values()].map((p) => ({ id: p.id, name: p.name }));
  },

  get(id: string) {
    return registry.get(id);
  },

  getActive() {
    return imapProvider;
  },

  setActive(id: string) {
    if (!registry.has(id)) throw new Error(`Unknown provider: ${id}`);
  },
};
