# 成人用 MIDI 数码钢琴续练自选曲

Wayfinder 地图草稿，待同步到 `sunstrikes/auto-fingering` 的 GitHub Issues。地图标签为 `wayfinder:map`。子议题正文与依赖保存在[待发布的决策题](adult-midi-decisions.md)。

## Destination

确定一次值得优先验证的改动，让下班后练琴的成人即使隔了几天，也能迅速接上喜欢的曲子，自主选择一处难点，并在原句中听出练习是否有用。规划结束时应有可交给开发的交互方案、推荐依据和验证方法。

## Notes

- 已确认的场景是 MIDI 数码钢琴、单人练习、自选曲目、练习间隔不固定。用户可以接受续练起点、改弹别处或随时结束。
- 已有 Guided Session 默认 25 分钟，可选 15、25、40 分钟，还有全曲快速分诊。排程已能用实际间隔衰减，并限制堆积的复习量。这些能力可直接用于对照。[启动卡](../../src/components/GuidedSessionLaunchCard.tsx) · [排程](../../src/guided/sessionPlanner.ts) · [跨次练习状态](../../src/guided/motorFsrs.ts)
- 一次完整的练习片段已有聚合记录。跨天回到一首曲子的入口，还需考虑首次导入、主动换段、弹到一半被打断三种情况。[领域术语](../../GLOSSARY.md)
- 后续访谈使用 grilling 和 domain-modeling，查证论文使用 research，讨论启动体验使用 prototype。

## Decisions so far

- [隔几天再打开曲子，第一屏该让人看见什么？](adult-midi-decisions.md#续练入口) 已选续练卡片，保留自行换段的入口。
- [什么时候值得建议回练，什么时候交给用户选？](adult-midi-decisions.md#续练起点) 优先采用用户指定的起点，再考虑两遍重复漏音，最后回到已知位置或选段。
- [如何判断新入口让有限的练琴时间更值？](adult-midi-decisions.md#试用结果如何决定去留) 分别用开始演奏所需时间和回到原句的表现评估入口与推荐。[开发规格](resume-card-spec.md)

## Not yet specified

首版范围与验收约定已经确认。入口是否保留及自动推荐是否默认开启，依赖实际试用结果。[开发规格](resume-card-spec.md)

## Out of scope

本轮围绕现有 MIDI 自练工作台。麦克风识别、教师端和新增课程库属于其他使用场景。
