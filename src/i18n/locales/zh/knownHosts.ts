import type { knownHostsEn } from "../en/knownHosts";

export const knownHostsZh: typeof knownHostsEn = {
  title: "已知主机",
  subtitle: "首次连接时记录的主机指纹，用于抵御中间人 (MITM) 攻击。",
  colHost: "主机与端口",
  colKeyType: "密钥类型",
  colFingerprint: "SHA-256 指纹",
  emptyHosts: "尚未记录任何受信任的主机密钥。",
  antiMitmNotice: "中间人攻击防护 (Anti-MITM)：若服务器的主机指纹发生非预期更改，Termimus 将立即终止连接。",
  searchPlaceholder: "按主机、端口、密钥类型或指纹搜索...",
  refresh: "刷新已知主机",
  reset: "重置",
  resetConfirm: {
    title: "重置受信任的主机密钥",
    message: "要重置 {{address}} 的受信任主机密钥吗？下次连接时，Termimus 将接受服务器的新密钥（首次使用时信任）。",
    confirmLabel: "重置密钥",
  },
};
