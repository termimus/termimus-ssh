export const knownHostsEn = {
  title: "Known Hosts",
  subtitle: "Fingerprints recorded on first connection to protect against MITM attacks.",
  colHost: "Host & Port",
  colKeyType: "Key Type",
  colFingerprint: "SHA-256 Fingerprint",
  emptyHosts: "No trusted host keys recorded yet.",
  antiMitmNotice: "Anti-MITM Protection: If a server's fingerprint changes unexpectedly, Termimus aborts the connection immediately.",
  searchPlaceholder: "Search by host, port, key type, or fingerprint...",
  refresh: "Refresh known hosts",
  reset: "Reset",
  resetConfirm: {
    title: "Reset Trusted Host Key",
    message: "Reset the trusted host key for {{address}}? Termimus will accept the server's new key on your next connection (Trust On First Use).",
    confirmLabel: "Reset Key",
  },
};
