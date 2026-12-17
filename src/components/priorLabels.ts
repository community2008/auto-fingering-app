import { defaultStrength, type PriorMode } from "../prior/types";

export const PRIOR_LABELS: Record<PriorMode, string> = {
  "local-service": "高精度服务",
  sequence: "乐句模型",
  temporal: "轻量网络",
  "model-assist": "Lumikey",
  dynamic: "动态优化",
};

export function strengthLabel(mode: PriorMode, value: number) {
  const normal = defaultStrength(mode);
  return value === normal ? "默认" : value < normal ? "较弱" : "较强";
}
