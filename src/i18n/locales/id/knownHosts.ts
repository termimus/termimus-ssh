import type { knownHostsEn } from "../en/knownHosts";

export const knownHostsId: typeof knownHostsEn = {
  title: "Known Hosts",
  subtitle: "Sidik jari dicatat saat koneksi pertama untuk melindungi dari serangan MITM.",
  colHost: "Host & Port",
  colKeyType: "Tipe Kunci",
  colFingerprint: "Sidik Jari SHA-256",
  emptyHosts: "Belum ada kunci host tepercaya yang dicatat.",
  antiMitmNotice: "Perlindungan Anti-MITM: Jika sidik jari server berubah tanpa diduga, Termimus akan membatalkan koneksi seketika.",
  searchPlaceholder: "Cari berdasarkan host, port, tipe kunci, atau sidik jari...",
  refresh: "Muat ulang known hosts",
  reset: "Reset",
  resetConfirm: {
    title: "Reset Kunci Host Tepercaya",
    message: "Reset kunci host tepercaya untuk {{address}}? Termimus akan menerima kunci baru server pada koneksi berikutnya (Trust On First Use).",
    confirmLabel: "Reset Kunci",
  },
};
