/**
 * IMAP server presets.
 *
 * Pure data — no I/O, no state. These exist so a user never has to know what a
 * hostname or a port is. "custom" is the escape hatch for everything not listed.
 *
 * Note on app passwords: most providers now refuse a plain account password over
 * IMAP when 2FA is on. The `instructions` are shown verbatim in the setup wizard,
 * so they should read as steps a non-technical person can follow.
 */

export interface ImapPreset {
  id: string;
  name: string;
  host: string;
  port: number;
  secure: boolean;
  /** Where the user generates an app password, opened in their real browser. */
  appPasswordUrl?: string;
  appPasswordRequired: boolean;
  instructions: string[];
}

export const IMAP_PRESETS: ImapPreset[] = [
  {
    id: "gmail",
    name: "Gmail",
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    appPasswordRequired: true,
    appPasswordUrl: "https://myaccount.google.com/apppasswords",
    instructions: [
      "Open your Google Account and go to Security",
      "Turn on 2-Step Verification if it is not already on",
      "Go to Security → App passwords",
      "Choose Mail, then Mac, and select Generate",
      "Copy the 16-character password and paste it below",
    ],
  },
  {
    id: "outlook",
    name: "Microsoft (Outlook.com)",
    host: "outlook.office365.com",
    port: 993,
    secure: true,
    appPasswordRequired: true,
    appPasswordUrl: "https://account.microsoft.com/security",
    instructions: [
      "This only works for a personal Outlook.com / Hotmail / Live account. A work or " +
        "school Microsoft 365 account cannot connect here — Microsoft has permanently " +
        "disabled password sign-in for IMAP on those accounts; only Outlook's own apps " +
        "can connect to them.",
      "Go to account.microsoft.com → Security → Advanced security options",
      "Turn on Two-step verification if it isn't already on",
      "Under \"App passwords\", create a new one",
      "Copy it and paste it below — not your normal Microsoft password",
    ],
  },
  {
    id: "icloud",
    name: "iCloud Mail",
    host: "imap.mail.me.com",
    port: 993,
    secure: true,
    appPasswordRequired: true,
    appPasswordUrl: "https://appleid.apple.com",
    instructions: [
      "Go to appleid.apple.com and sign in",
      "Open Sign-In and Security → App-Specific Passwords",
      "Generate a password and copy it",
      "Use your full iCloud address (including @icloud.com) below",
    ],
  },
  {
    id: "yahoo",
    name: "Yahoo Mail",
    host: "imap.mail.yahoo.com",
    port: 993,
    secure: true,
    appPasswordRequired: true,
    appPasswordUrl: "https://login.yahoo.com/account/security",
    instructions: [
      "Open Yahoo Account Security",
      "Select Generate app password and choose Other App",
      "Copy the password and paste it below",
    ],
  },
  {
    id: "fastmail",
    name: "Fastmail",
    host: "imap.fastmail.com",
    port: 993,
    secure: true,
    appPasswordRequired: true,
    appPasswordUrl: "https://app.fastmail.com/settings/security/passwords",
    instructions: [
      "Go to Fastmail Settings → Privacy & Security → App Passwords",
      "Create a new app password with Mail (IMAP) access",
      "Copy the password and paste it below",
    ],
  },
  {
    id: "proton",
    name: "Proton Mail (via Bridge)",
    host: "127.0.0.1",
    port: 1143,
    secure: false,
    appPasswordRequired: false,
    instructions: [
      "Install Proton Mail Bridge on this Mac and make sure it is running",
      "Sign in to Bridge with your Proton account",
      "Open Bridge → your account → Mailbox configuration",
      "Use the Bridge password shown there, not your Proton password",
    ],
  },
  {
    id: "custom",
    name: "Other / Custom IMAP",
    host: "",
    port: 993,
    secure: true,
    appPasswordRequired: false,
    instructions: [
      "Enter your provider's IMAP server and port below",
      "Almost all providers use port 993 with SSL/TLS",
      "Your provider's help pages will list these under 'IMAP settings'",
    ],
  },
];

export function getPreset(id: string): ImapPreset | undefined {
  return IMAP_PRESETS.find((p) => p.id === id);
}

/**
 * Plaintext IMAP is only ever acceptable to a server on this machine — that is the
 * Proton Bridge case, where the "network" never leaves the loopback interface.
 * Anywhere else, an unencrypted connection would put the user's password on the wire.
 */
export function isLoopbackHost(host: string): boolean {
  const h = (host || "").trim().toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}
